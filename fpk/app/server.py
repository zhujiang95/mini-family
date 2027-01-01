#!/usr/bin/env python3
# 小家庭 数据中心服务端：静态托管（主页+模块页）+ 统一 seq 分区数据接口 + 存量迁移 + 天气代理。
#
# 数据统一落盘 var/data.json：{app:'mini-family', sections:{<分区名>:{seq,ts,ver,data}}}
# 分区命名约定：cal.*（时光日历）/ tree.*（小家族）/ 后续 <前缀>.*。
# 手机 APK（file:// 来源）经 CORS 头跨源访问；网页端同源直连。
#
# 迁移（POST /api/migrate，手动/安装后触发，幂等）：
#   NAS 本机互拉 127.0.0.1:8080（web-calendar）→ 分区加前缀 cal.
#                127.0.0.1:8093（minifamily） → 分区加前缀 tree.
#   已存在（seq>0）的分区跳过；沿用远端 seq，保证客户端 seq 语义连续。
#
# 天气（GET /api/weather?lat=&lon=）：Open-Meteo 代理 + 30 分钟缓存，
#   返回 {ok, code, temp, tmax, tmin}，中文现象文案由客户端映射。
#
# 照片书（照片目录只读接口，供 photo-book 模块用）：
#   GET /api/photos?dir=<相对子目录>&limit= → 列举照片根目录一层（照片白名单扩展名 +
#   毫秒时间戳/字节大小 + 子目录名，不递归）；根目录优先读 server.py 同目录
#   photos_root.txt（单行绝对路径），缺失则用 <server.py目录>/photos（自动创建）。
#   GET /api/photo?src=<相对路径>&th=<最长边> → 原图/缩略图字节流；th 1..2000 时
#   尝试 PIL 缩略（JPEG q=80），无 PIL 或失败回退原图。仅 GET，其余方法 405。
#
# 统一文件服务（2026-12-27，家当/日历/族谱/健康等模块图片附件）：
#   POST /api/file?path=<pic/开头相对路径> → body 原始文件字节，落盘 <DATA_ROOT>/pic/<path>
#   （tmp+os.replace 原子写，扩展名白名单防脚本落盘）；GET /pic/<path> 回文件字节（长缓存）。
#   JSON 只存元数据（图片 ID/相对路径/原始文件名/大小），不存 Base64；客户端统一经
#   js/fileservice.js 读写，禁止各业务模块自行拼路径。
#
# 安装包归档（只保留最新，便于整目录备份）：
#   启动时 + 每次 GET /version.json（手机热更新检查）时，把 www/apk 下的 *.apk/*.fpk
#   同步复制到 <数据目录>/installers/（同名同字节数则跳过），并删除归档目录里
#   不在当前包内的旧版本文件——历史安装包不在 NAS 沉淀，备份目录始终只有最新包。
import io
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import urllib.error
import hashlib
import zipfile
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

APPDEST = os.environ.get('TRIM_APPDEST', '/var/apps/mini-family')
# ⚠️ 实测飞牛注入的 TRIM_APPDEST 是安装根（如 /vol1/@appcenter/mini-family），不带 target 层
PKGVAR = os.environ.get('TRIM_PKGVAR', '/var/apps/mini-family/var')
WWWDIR = os.environ.get('TRIM_WWW') or os.path.join(APPDEST, 'www')
# argv 里数字参数才是端口（--selfcheck 等标志位跳过，本地试运行不再被端口解析绊倒）
_port_arg = next((a for a in sys.argv[1:] if a.isdigit()), None)
PORT = int(os.environ.get('TRIM_SERVICE_PORT') or _port_arg or 8090)
MAX_BODY = 64 * 1024 * 1024  # 请求体上限 64MB（小家族含照片 dataURL，整包同步体积较大）
APP = 'mini-family'

# ===== NAS 端 Web 热更新（req4：GitHub Release 拉整包 → 校验 → 原子换 www）=====
# 配置/进度/缓存/日志全部归位 <DATA_ROOT>/ota/ 子目录（v2.1.9 目录规范化）：
# 配置 ota/ota_cfg.json：{"repo":"owner/repo","proxy":"https://ghfast.top/","channel":"stable",
#                                  "dlTimeout":60,"retries":3}（后两项可省，见 ota_cfg 默认值）
# 进度 ota/ota_state.json；缓存 ota/ota_cache.json；
# 下载 ota/ota_download.zip（Range 断点续传，取消/失败后重试不从头下）；
# 暂存 ota/ota_stage/www；旧版备份 ota/www_bak；更新日志 ota/ota_update.log。
# 发布资产约定：web-dist.zip（内含 www/ 前缀整包 + server/server.py 服务端副本）
#   + version.json（{"version","minVer","channel","notes","size","zipSha256","serverSha256"}；
#   后三项可选——旧版 server 忽略未知字段，server/server.py 条目被旧版 extractall 解出后
#   随暂存目录丢弃，完全向后兼容）。
# 两层热更（2026-12-28 v2.1.6）：换完 www 后若包内 server/server.py 与当前不同——
#   sha256 核对 + 子进程 --selfcheck 试运行（编译+模块级执行，不绑端口）→ 备份 server.py.bak
#   → 原子替换 → 写最终 done 状态 → os.execv 原地重启（PID 不变，PID 文件/app.log 句柄仍有效）；
#   校验不过则保留原版旧服务端继续服务（www 已换新）。cmd/main start 兜底：server.py 启动即崩
#   时自动回滚 server.py.bak 再试一次。
# 失败提示细分（2026-12-27 req4）：错误码 code + 失败阶段 failStage + HTTP 状态码 + 字节进度 + 日志路径，
# 覆盖：DNS 解析失败/超时/HTTP 错误/下载中断/SHA256 校验失败/包损坏/磁盘空间不足/权限不足/
#       解压或替换失败/当前版本低于 minVer 不支持该更新包。GitHub API 不通且配了 proxy 时，
#       自动走镜像固定地址 releases/latest/download/（免 api.github.com，绕开 NAS DNS/被墙问题）。
# 启动时 ota_recover_www() 兜底：断电卡在「旧目录已挪走、新目录未换入」时自动从 www_bak 回滚。
UA_OTA = {'User-Agent': 'mini-family-ota', 'Accept': 'application/vnd.github+json'}
OTA_LOG_MAX = 400  # 更新日志最多保留行数（防无限增长）


class OTAError(Exception):
    # 带错误码的更新失败：客户端按 code 展示对应排查提示，按 failStage 定位失败环节
    def __init__(self, msg, code='net', http=None, extra=None):
        super().__init__(msg)
        self.code = code
        self.http = http
        self.extra = extra or {}


class OTACancel(Exception):
    pass


OTA_CANCEL = threading.Event()  # 「取消更新」置位；下载循环逐块检查
OTA_RUN = threading.Lock()      # 防并发双任务下载


def _fmt_b(n):
    n = int(n or 0)
    if n >= 1 << 30:
        return '%.2fGB' % (n / float(1 << 30))
    if n >= 1 << 20:
        return '%.1fMB' % (n / float(1 << 20))
    if n >= 1 << 10:
        return '%dKB' % (n // (1 << 10))
    return '%dB' % n


def _net_reason(e):
    # 网络异常细分 → (错误码, 中文说明, HTTP状态码)；关键词覆盖 Linux/BusyBox 常见报错文案
    if isinstance(e, urllib.error.HTTPError):
        tips = {403: 'GitHub 接口限流或被拒（403），稍后再试',
                404: 'GitHub 上找不到该 Release/资源（404），检查 ota_cfg.json 的 repo 是否正确',
                429: 'GitHub 接口限流（429），稍后再试'}
        return 'http_%s' % e.code, tips.get(e.code, 'GitHub 返回 HTTP %s' % e.code), e.code
    reason = str(getattr(e, 'reason', '') or e)
    low = reason.lower()
    if isinstance(e, socket.timeout) or 'timed out' in low or 'timeout' in low:
        return 'timeout', '连接超时（GitHub 访问不通，可配置 proxy 镜像加速）', None
    if ('getaddrinfo' in low or 'name or service not known' in low
            or 'temporary failure in name resolution' in low
            or 'no address associated' in low or 'nodename nor servname' in low):
        return 'dns', '域名解析失败（NAS 无法解析 GitHub 域名，请检查 DNS/外网，或配置 proxy 镜像）', None
    if 'connection reset' in low:
        return 'reset', '连接被重置（网络不稳或被墙，建议配置 proxy 镜像）', None
    if 'connection refused' in low:
        return 'refused', '连接被拒绝', None
    if 'ssl' in low or 'certificate' in low:
        return 'ssl', 'SSL/TLS 证书错误（检查 NAS 系统时间/证书库）', None
    return 'net', reason or '网络连接失败', None


def _os_code(e):
    # 本地文件系统 OSError → 错误码
    if isinstance(e, OSError):
        if e.errno in (13, 1):  # EACCES / EPERM
            return 'permission'
        if e.errno == 28:  # ENOSPC
            return 'disk_full'
    return 'unknown'


OTA_LOG_LOCK = threading.Lock()  # 日志「追加-裁剪」互斥：下载/自动检查/HTTP 线程并发裁剪曾互相丢行


def ota_log(msg, level='INFO'):
    # 追加一行更新日志（客户端「查看日志」经 /api/ota/log 读取），超长裁剪。
    # 级别 INFO/WARN/ERR（req：日志规范，2026-12-31）：失败场景一律 ERR，告警 WARN
    try:
        path = os.path.join(OTA_DIR, 'ota_update.log')
        with OTA_LOG_LOCK:
            with open(path, 'a', encoding='utf-8') as f:
                f.write('%s [%s] %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), level, msg))
            with open(path, encoding='utf-8') as f:
                lines = f.readlines()
            if len(lines) > OTA_LOG_MAX:
                with open(path, 'w', encoding='utf-8') as f:
                    f.writelines(lines[-OTA_LOG_MAX:])
    except OSError:
        pass


def ota_fail(stage, code, msg, extra=None, http=None):
    st = {'stage': 'fail', 'pct': 0, 'msg': msg, 'code': code, 'failStage': stage,
          'logFile': os.path.join(OTA_DIR, 'ota_update.log')}
    if http:
        st['http'] = http
    if extra:
        st.update(extra)
    ota_log('stage=%s code=%s http=%s %s %s'
            % (stage, code, http or '-', msg, json.dumps(extra or {}, ensure_ascii=False)), 'ERR')
    ota_state(st)


def ota_cfg():
    # 自动更新策略（2026-12-31，req 自动更新）：默认全关 = 升级后行为与旧版完全一致；
    #   autoCheck 1=定时自动检查（只读 Release 写缓存/提示，不下载）
    #   autoInstall 'off'|'install'：install=检查到新版本且通过闸门（校验过/磁盘足/锁空闲/
    #     夜间窗口内）后自动走与手动完全相同的 _ota_work 全链路
    #   checkIntervalH 检查间隔小时(1-24)；nightOnly 1=仅 installWindow 窗口内自动安装
    cfg = {'repo': os.environ.get('XJ_OTA_REPO', 'zhujiang95/mini-family'),
           'proxy': os.environ.get('XJ_OTA_PROXY', ''),
           'channel': 'stable',
           'dlTimeout': 60,  # 下载/校验单请求超时（秒）
           'retries': 3,     # 下载网络错误重试次数（断点续传）
           'autoCheck': 0,
           'autoInstall': 'off',
           'checkIntervalH': 6,
           'nightOnly': 0,
           'installWindow': '02:00-05:00'}
    try:
        # utf-8-sig：兼容用户用记事本手改后留下的 BOM 头
        with open(os.path.join(OTA_DIR, 'ota_cfg.json'), encoding='utf-8-sig') as f:
            c = json.load(f)
        for k in ('repo', 'proxy', 'channel'):
            if isinstance(c.get(k), str) and c[k]:
                cfg[k] = c[k]
        for k in ('dlTimeout', 'retries'):
            if isinstance(c.get(k), int) and c[k] > 0:
                cfg[k] = c[k]
        if isinstance(c.get('autoCheck'), int):
            cfg['autoCheck'] = 1 if c['autoCheck'] else 0
        if c.get('autoInstall') in ('off', 'install'):
            cfg['autoInstall'] = c['autoInstall']
        # 间隔上限 168h（2026-12-31）：设置页新增「天」单位（7 天=168h），旧值 1-24 天然兼容
        if isinstance(c.get('checkIntervalH'), int) and 1 <= c['checkIntervalH'] <= 168:
            cfg['checkIntervalH'] = c['checkIntervalH']
        if isinstance(c.get('nightOnly'), int):
            cfg['nightOnly'] = 1 if c['nightOnly'] else 0
        win = str(c.get('installWindow') or '')
        if _win_ok(win):
            cfg['installWindow'] = win
    except Exception:
        pass
    return cfg


def ota_state_file():
    return os.path.join(OTA_DIR, 'ota_state.json')


def ota_token():
    # 远程触发授权码（req：APP 远程更新鉴权，2026-12-31）：32 位随机 hex，首次使用自动生成
    # 并持久化 ota/ota_token.json。同源网页端写操作不走本闸门；仅无 Origin（本机脚本）与
    # Origin:null（APK file://）的写请求要求携带。授权码不进日志、不随接口外泄（查看限同源）。
    path = os.path.join(OTA_DIR, 'ota_token.json')
    try:
        with open(path, encoding='utf-8') as f:
            t = (json.load(f) or {}).get('token')
        if t:
            return str(t)
    except Exception:
        pass
    t = os.urandom(16).hex()
    try:
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'token': t}, f)
        os.replace(tmp, path)
    except OSError:
        pass
    return t


def ota_token_reset():
    # 重新生成授权码：旧码立即失效（怀疑泄露/换绑设备时用）
    path = os.path.join(OTA_DIR, 'ota_token.json')
    t = os.urandom(16).hex()
    try:
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'token': t}, f)
        os.replace(tmp, path)
    except OSError as e:
        return {'ok': False, 'err': str(e)}
    ota_log('token: reset (previous token revoked)')
    # 返回新码：携旧码自助重置的远端（APP 换绑）需要拿到新码才能继续触发
    return {'ok': True, 'token': t}


OTA_STATE_LOCK = threading.Lock()  # ota_state 读改写互斥：下载进度线程与自动检查线程并发写曾互相覆盖


def ota_state(upd=None):
    with OTA_STATE_LOCK:
        st = {}
        try:
            with open(ota_state_file(), encoding='utf-8') as f:
                st = json.load(f)
        except Exception:
            st = {}
        if upd:
            st.update(upd)
            st['ts'] = int(time.time() * 1000)
            tmp = ota_state_file() + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(st, f, ensure_ascii=False)
            os.replace(tmp, ota_state_file())
        return st


def local_web_version():
    try:
        with open(os.path.join(WWWDIR, 'version.txt'), encoding='utf-8') as f:
            return f.read().strip() or 'unknown'
    except OSError:
        return 'unknown'


def pkg_manifest_version():
    # 诊断字段（v2.6.0 版本统一）：best-effort 读安装根 fpk manifest 的 version= 行，
    # 供 /api/debug 核对「飞牛应用中心版本（装包清单）vs NAS 网页 version.txt」是否漂移
    # ——v2.4.0 事故里 web-dist.zip 携带旧戳（2.1.16），两者不一致正是自检提示版本跳转的根因
    parent = os.path.dirname(APPDEST.rstrip('/')) if APPDEST.rstrip('/') != '/' else '/'
    for p in (os.path.join(APPDEST, 'manifest'), os.path.join(parent, 'manifest')):
        try:
            with open(p, encoding='utf-8', errors='replace') as f:
                for line in f:
                    if line.startswith('version='):
                        return line.split('=', 1)[1].strip()
        except OSError:
            continue
    return None


def ver_tuple(v):
    # 'v1.9.2'/'1.9.2' → (1,9,2)；解析失败 → (0,);
    # 带预发布后缀（'2.1.11-rc1'/'-beta2' 等）→ 追加 -1 段，保证低于同名正式版 (2,1,11)
    s = str(v).strip().lstrip('vV')
    pre = '-' in s
    s = s.split('-', 1)[0]
    nums = []
    for part in s.split('.'):
        m = re.match(r'\d+', part)
        if not m:
            break
        nums.append(int(m.group()))
    if not nums:
        return (0,)
    if pre:
        nums.append(-1)
    return tuple(nums)


def gh_url(cfg, url):
    # 国内网络加速：可配 ghfast/ghproxy 类前缀，仅拼接 https 链接
    p = cfg.get('proxy') or ''
    if p and url.startswith('https://') and not url.startswith(p):
        return p + url
    return url


DEFAULT_MIRROR = 'https://ghfast.top/'  # 内置兜底镜像（与 ota_cfg.default.json 一致）


def _gh_candidates(cfg, url):
    """一个资源的多源候选列表（有序去重）：已配 proxy → 内置镜像 → 直连。
    url 若已带 proxy 前缀（镜像模式产物）则不再重复拼接。返回 [(源标签, 完整url)]。
    非 https 资源（本地 http/file 测试地址等）不做镜像改写，原样单候选。"""
    if not url.startswith('https://'):
        return [('direct', url)]
    raw = url
    for pre in (cfg.get('proxy') or '', DEFAULT_MIRROR):
        # 镜像模式的 URL 已带前缀：剥掉还原成 github 原始地址再组候选，避免双重前缀
        if pre and raw.startswith(pre):
            raw = raw[len(pre):]
            break
    seq = []
    if cfg.get('proxy'):
        seq.append(gh_url(cfg, raw))
    seq.append(DEFAULT_MIRROR + raw)
    seq.append(raw)
    out = []
    for u in seq:
        if u.startswith('https://') and all(u != x[1] for x in out):
            out.append((u.split('/', 3)[2], u))
    return out or [('direct', url)]


def _ota_fetch_json_any(cfg, url, what):
    """按多源候选依次抓取 JSON，全部失败抛出带尝试轨迹的 OTAError（code=manifest_*）。"""
    errs, kinds, https, labels = [], [], [], []
    for label, u in _gh_candidates(cfg, url):
        try:
            j = _ota_fetch_json(u)
            if labels:
                ota_log('manifest: ok via %s (tried %s)' % (label, ' -> '.join(labels)))
            return j
        except Exception as e:
            kind, msg, http = _net_reason(e)
            labels.append(label)
            errs.append('%s:%s' % (label, msg))
            kinds.append(kind)
            https.append(http)
            ota_log('manifest: via %s fail code=%s %s' % (label, kind, msg))
    last = len(labels) - 1
    raise OTAError('%s获取失败：%s（已依次尝试 %s）' % (what, '；'.join(errs), ' → '.join(labels)),
                   'manifest_' + (kinds[last] or 'net'), https[last])


def _ota_fetch_json(url, timeout=15):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA_OTA), timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def ota_check(trigger='manual'):
    # trigger：检查触发来源（manual 手动 / auto 定时自检 / remote APP 远程触发），
    # 入日志便于区分「自检提示版本跳变」是哪条链路报出来的（v2.6.0 日志增强）
    cfg = ota_cfg()
    local = local_web_version()
    mirror_mode = False
    ota_log('check: start local=%s repo=%s trigger=%s' % (local, cfg['repo'], trigger))
    # 上次检测时间落盘（req：设置页展示「上次/下次检测」；无论成败都算一次检测动作）
    ota_state({'checkedAt': int(time.time() * 1000)})
    kind = msg = http = None
    rel = None
    # 检测阶段重试（req：检测重试，2026-12-31）：直连 API 最多 3 次（退避 2s/4s），
    # 仅网络类错误与匿名限流（403/429）值得重试；其余 http_4xx 重试无意义，直接进镜像兜底
    for attempt in range(3):
        try:
            rel = _ota_fetch_json('https://api.github.com/repos/%s/releases/latest' % cfg['repo'])
            break
        except Exception as e:
            kind, msg, http = _net_reason(e)
            ota_log('check: api attempt=%d fail code=%s %s' % (attempt + 1, kind, msg), 'WARN')
            if attempt >= 2 or (kind.startswith('http') and kind not in ('http_403', 'http_429')):
                break
            time.sleep(2 * (attempt + 1))
    if rel is None:
        # GitHub API 不通 → 改走镜像固定地址 releases/latest/download/（免 api.github.com）；
        # 未配 proxy 时也用内置兜底镜像（国内 NAS 直连 GitHub 大概率不通）；
        # 403/429 匿名限流同样走镜像兜底（2026-12-31 体检：限流时段夜间自动检查连续失败）
        if not kind.startswith('http') or kind in ('http_403', 'http_429'):
            mirror_pre = cfg.get('proxy') or DEFAULT_MIRROR
            try:
                base = 'https://github.com/%s/releases/latest/download/' % cfg['repo']
                murl = mirror_pre + base + 'version.json'
                manifest = _ota_fetch_json(murl)
                rel = {'tag_name': str(manifest.get('version') or 'latest'),
                       'body': str(manifest.get('notes') or ''),
                       'published_at': None,
                       'assets': [
                           {'name': 'version.json', 'browser_download_url': murl,
                            'size': 0, 'digest': str(manifest.get('sha256') or '')},
                           {'name': 'web-dist.zip',
                            'browser_download_url': mirror_pre + base + 'web-dist.zip',
                            'size': int(manifest.get('size') or 0),
                            'digest': str(manifest.get('zipSha256') or '')}]}
                mirror_mode = True
                ota_log('check: mirror fallback ok via %s' % mirror_pre)
            except Exception as e2:
                kind2, msg2, http2 = _net_reason(e2)
                raise OTAError('GitHub 不可达：API %s；镜像(%s) %s'
                               % (msg, mirror_pre.split('/', 3)[2], msg2),
                               kind2 or kind, http2 or http, {'via': 'api+mirror'})
        else:
            raise OTAError(msg, kind, http, {'via': 'api'})
    remote = str(rel.get('tag_name') or '').lstrip('vV') or 'unknown'
    notes = str(rel.get('body') or '')
    min_ver = ''
    server_sha = ''
    manifest = None
    asset = None
    for a in rel.get('assets') or []:
        name = a.get('name') or ''
        if name == 'version.json' and manifest is None:
            manifest = _ota_fetch_json_any(cfg, a['browser_download_url'], '版本信息 version.json')
        if name == 'web-dist.zip' and asset is None:
            asset = {'name': name, 'size': int(a.get('size') or 0),
                     'url': a['browser_download_url'],
                     'sha256': str(a.get('digest') or '')}
    if isinstance(manifest, dict):
        if manifest.get('version'):
            remote = str(manifest['version'])
        notes = str(manifest.get('notes') or notes)
        min_ver = str(manifest.get('minVer') or '')
        server_sha = str(manifest.get('serverSha256') or '')
        if manifest.get('zipUrl') and not asset:
            # 镜像/自建 version.json 可直接内附 zip 地址（zipUrl/sha256/size 可选）
            asset = {'name': 'web-dist.zip', 'size': int(manifest.get('size') or 0),
                     'url': str(manifest['zipUrl']), 'sha256': str(manifest.get('sha256') or '')}
    if not asset:
        raise OTAError('Release 里没有 web-dist.zip 更新包（发布不完整）', 'no_asset')
    upd = ver_tuple(remote) > ver_tuple(local)
    force = bool(min_ver) and ver_tuple(min_ver) > ver_tuple(local)
    info = {'ok': True, 'local': local, 'remote': remote, 'version': remote,
            'tag': rel.get('tag_name'),
            'notes': notes, 'update': upd, 'force': force, 'asset': asset,
            'minVer': min_ver, 'serverSha256': server_sha, 'mirror': mirror_mode,
            'publishedAt': rel.get('published_at'),
            'cfg': {'repo': cfg['repo'], 'channel': cfg['channel'], 'proxy': bool(cfg['proxy'])}}
    try:
        # tmp + os.replace 原子写：并发 check 时旧实现直接覆写可能被读到截断 JSON（apply 报 no_info）
        tmp = os.path.join(OTA_DIR, 'ota_cache.json.tmp')
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(info, f, ensure_ascii=False)
        os.replace(tmp, os.path.join(OTA_DIR, 'ota_cache.json'))
    except OSError:
        pass
    # version 键（2026-12-31 修复）：_ota_work 用 info['version'] 组装安装后自检的
    # verify['to']，缓存缺该键时 to 恒空串 → 自检版本项恒失败、设置页「上次更新自检」恒异常
    # 日志字段（v2.6.0 req：本地版本/远端最新版本/比对结果/是否需要更新/拉取包地址/触发来源）
    ota_log('check: done local=%s remote=%s update=%s url=%s size=%s trigger=%s%s'
            % (local, remote, 'yes' if upd else 'no', asset.get('url') or '-',
               _fmt_b(asset.get('size') or 0), trigger,
               ' via-mirror' if mirror_mode else ''))
    return info


# ---------- 手机 App OTA 新链（2027-01-02 v2.6.4）：GitHub Release 最新 App 包的 NAS 代理 ----------
# 背景：旧链 App 读 NAS www/version.json（build-fpk 从构建时内嵌 APK 生成，版本永远=NAS 已装
# fpk，lockstep）——GitHub Release 上更新的 App 包对手机不可见。新链由 NAS 服务端代理 Release
# 固定资产（多源候选：proxy 镜像 → 直连，与 fpk 链共用 _gh_candidates）：
#   /api/apkota/check       → releases/latest/download/app-version.json（publish-release.ps1 上传，
#                             App schema 与旧链一致：versionCode/versionName/apkUrl/whatsnew*）
#   /api/apkota/latest.apk  → releases/latest/download/mini-family-latest.apk 流式转发
# 飞牛 fpk 的 Web OTA（/api/ota/*）完全独立，不共用任何检查/下载状态；App 端新链失败自动回退旧链。

def apkota_check():
    """拉 Release 最新 app-version.json 并把 apkUrl 改写为 NAS 代理端点。失败抛 OTAError。"""
    cfg = ota_cfg()
    url = 'https://github.com/%s/releases/latest/download/app-version.json' % cfg['repo']
    j = _ota_fetch_json_any(cfg, url, 'App 版本信息 app-version.json')
    if not isinstance(j, dict) or not j.get('versionCode') or not j.get('versionName'):
        raise OTAError('app-version.json 内容不完整（缺 versionCode/versionName）', 'manifest_bad')
    j['apkUrl'] = '/api/apkota/latest.apk'  # 手机端拼 base 后从 NAS 中转下载（GitHub 直连不通也能装）
    j['ok'] = True
    ota_log('apkota: check ok code=%s name=%s' % (j.get('versionCode'), j.get('versionName')))
    return j


def apkota_stream_to(handler):
    """把 Release 最新 APK 字节流转发给客户端（透传 Content-Length 供手机端下载进度条）。
    重试只允许发生在响应头发出之前；转发中途异常（客户端断开等）直接上抛。"""
    cfg = ota_cfg()
    url = 'https://github.com/%s/releases/latest/download/mini-family-latest.apk' % cfg['repo']
    last = None
    for label, u in _gh_candidates(cfg, url):
        sent_head = False
        try:
            req = urllib.request.Request(u, headers=UA_OTA)
            with urllib.request.urlopen(req, timeout=60) as r:
                if r.status != 200:
                    raise OTAError('HTTP %s' % r.status, 'http_%s' % r.status)
                total = r.headers.get('Content-Length')
                handler.send_response(200)
                handler.send_header('Content-Type', 'application/vnd.android.package-archive')
                if total:
                    handler.send_header('Content-Length', total)
                handler.end_headers()
                sent_head = True
                while True:
                    chunk = r.read(65536)
                    if not chunk:
                        break
                    handler.wfile.write(chunk)
            ota_log('apkota: apk streamed via %s (%s bytes)' % (label, total or '?'))
            return
        except Exception as e:
            if sent_head:
                raise  # 已向客户端输出，无法换源重试
            last = e
            ota_log('apkota: apk via %s fail %s' % (label, e), 'WARN')
    raise OTAError('最新 APK 拉取失败：%s' % last, 'net')


def _ota_check_disk(need, where):
    free = shutil.disk_usage(DATA_ROOT).free
    if free < need:
        raise OTAError('磁盘空间不足：%s 需要约 %s，当前可用 %s（目录 %s）'
                       % (where, _fmt_b(need), _fmt_b(free), DATA_ROOT), 'disk_full',
                       extra={'freeBytes': int(free), 'needBytes': int(need)})


def _sha256_file(path):
    # 大文件分块求 SHA256（下载自校验 / 解压前校验共用）
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for blk in iter(lambda: f.read(1 << 20), b''):
            h.update(blk)
    return h.hexdigest()


def _ota_download(cfg, asset, cancel):
    # 断点续传（Range）+ 网络错误指数退避重试 → ota_download.zip
    # 失败抛 OTAError（code=download_*），用户取消抛 OTACancel
    url = asset.get('url')
    if not url:
        raise OTAError('没有可下载的更新地址，请先「检查更新」', 'no_url')
    total_hint = int(asset.get('size') or 0)
    timeout = int(cfg.get('dlTimeout') or 60)
    retries = max(1, int(cfg.get('retries') or 3))
    dst = os.path.join(OTA_DIR, 'ota_download.zip')

    def _dl_one(url):
        """单一源下载（Range 断点续传 + 网络错误指数退避重试）；失败抛 OTAError(code=download_*)."""
        for attempt in range(1, retries + 1):
            done = os.path.getsize(dst) if os.path.isfile(dst) else 0
            if total_hint and done > total_hint:
                done = 0
                try:
                    os.remove(dst)
                except OSError:
                    pass
            if total_hint and done == total_hint:
                return  # 断点文件已完整（上次校验失败留下），直接进校验，避免 Range 越界 416
            if not done:
                need = int((total_hint or 100 * 1024 * 1024) * 1.2) + 32 * 1024 * 1024
                _ota_check_disk(need, '下载更新包')

            last_prog = [0.0]  # 进度落盘节流（2026-12-31）：原实现每 64KB 块全量读写一次
                               # ota_state.json，100MB 包≈1600 次写放大，NAS 介质吃不消

            def prog(msg=None, done=done, total=0, attempt=attempt, resume=False, force=False):
                now = time.time()
                if not force and total and 0 < done < total and now - last_prog[0] < 1.0:
                    return  # 下载中至多 1s 落盘一次；起点/完成/未知总长不节流
                last_prog[0] = now
                st = {'stage': 'download', 'attempt': attempt, 'resume': resume,
                      'bytes': {'done': int(done), 'total': int(total or 0)},
                      'msg': msg or ('下载更新包 %s/%s' % (_fmt_b(done), _fmt_b(total) if total else '?'))}
                if total:
                    st['pct'] = min(99, done * 100 // total)
                ota_state(st)

            headers = dict(UA_OTA)
            if done:
                headers['Range'] = 'bytes=%d-' % done
            try:
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    resume = r.status == 206 and done > 0
                    restart = False
                    if r.status == 200:
                        done = 0  # 服务器不支持续传 → 从头下
                    else:
                        # 206 核对 Content-Range：起始必须等于断点、远端总长必须与清单一致，
                        # 防镜像/代理返回错位字节或旧版本内容混入续传流（2026-12-28 NAS 实测坏包）
                        m = re.match(r'bytes\s+(\d+)-(\d+)/(\d+)',
                                     r.headers.get('Content-Range') or '')
                        if m:
                            start, rtot = int(m.group(1)), int(m.group(3))
                            if start != done or (total_hint and rtot != total_hint):
                                ota_log('download: attempt=%d range mismatch start=%s expect=%d rtot=%s hint=%s → restart'
                                        % (attempt, start, done, rtot, total_hint))
                                done = 0
                                restart = True
                        else:
                            # 206 但缺 Content-Range（代理剥离响应头）：无法核对续传起点
                            ota_log('download: attempt=%d 206 without Content-Range → restart' % attempt)
                            done = 0
                            restart = True
                    if restart:
                        # 2026-12-31 修复：请求带了 Range 却对不上断点时，响应流是从旧断点位置
                        # 开始的内容——原实现仅置 done=0 继续用 'wb' 落盘，清单无 size 时缺少
                        # 总长核对会产出缺头坏包（只能靠 sha 兜底）→ 丢弃响应、删缓存、
                        # 下一轮不带 Range 整包重下
                        try:
                            os.remove(dst)
                        except OSError:
                            pass
                        if attempt >= retries:
                            raise OTAError('下载失败：断点校验连续错位（已重试 %d 次），请重新检查更新'
                                           % retries, 'download_range')
                        if cancel.wait(2):
                            raise OTACancel()
                        continue
                    cl = r.headers.get('Content-Length')
                    if cl:
                        total = (int(cl) + done) if resume else int(cl)
                    else:
                        total = total_hint or 0
                    if total_hint and total and total != total_hint:
                        # 远端文件总长与清单不符 = 内容不是这个版本的包（旧缓存），整包报废换源
                        raise OTAError('源文件大小 %s 与清单 %s 不符（旧版本缓存？）'
                                       % (_fmt_b(total), _fmt_b(total_hint)), 'download_size')
                    prog('下载更新包%s %s/%s' % ('·续传' if resume else '',
                                                _fmt_b(done), _fmt_b(total) if total else '?'),
                         done, total, attempt, resume, force=True)
                    ota_log('download: attempt=%d status=%s from_byte=%d total=%s'
                            % (attempt, r.status, done, total or '?'))
                    remaining = int(cl) if cl else None  # 按 Content-Length 精确读，读满即停
                    with open(dst, 'ab' if resume else 'wb') as f:
                        while True:
                            if cancel.is_set():
                                raise OTACancel()
                            chunk = r.read(65536 if remaining is None else min(65536, remaining))
                            if not chunk:
                                break
                            f.write(chunk)
                            done += len(chunk)
                            if remaining is not None:
                                remaining -= len(chunk)
                                if remaining <= 0:
                                    break  # 该连接承诺的字节已读完，后续乱流不进文件
                            if total:
                                prog(done=done, total=total, attempt=attempt, resume=resume)
                    if total and done < total:
                        raise OTAError('下载中断：连接提前断开（已下 %s/%s）'
                                       % (_fmt_b(done), _fmt_b(total)), 'download_short',
                                       extra={'bytesDone': done, 'bytesTotal': total})
                    return
            except (OTACancel, OTAError):
                raise
            except Exception as e:
                kind, msg, http = _net_reason(e)
                ota_log('download: attempt=%d fail code=%s %s' % (attempt, kind, msg))
                if cancel.is_set():
                    raise OTACancel()
                if attempt >= retries or kind.startswith('http'):
                    raise OTAError('下载失败（第 %d/%d 次尝试，已下 %s）：%s'
                                   % (attempt, retries, _fmt_b(done), msg),
                                   'download_' + kind, http,
                                   {'bytesDone': done, 'retries': retries})
                # 退避等待改为可被取消的 wait：用户点「取消更新」立即中断而非睡满退避期
                if cancel.wait(min(30, 2 ** attempt)):
                    raise OTACancel()

    # 多源依次尝试：已配镜像 → 内置镜像 → 直连。内容同一份文件，断点跨源续传；
    # 每个源下完立即就地 sha256 自校验——镜像代理错乱吐坏流时删缓存换源整包重下，
    # 坏包绝不进解压阶段；全部源失败才报错并附尝试轨迹
    want = str(asset.get('sha256') or '').split(':')[-1].lower()
    tried, last = [], None
    for clabel, curl in _gh_candidates(cfg, url):
        try:
            _dl_one(curl)
            if want:
                got = _sha256_file(dst)
                if got != want:
                    ota_log('download: sha mismatch via %s got=%s expect=%s → drop cache & retry next source'
                            % (clabel, got[:12], want[:12]), 'WARN')
                    try:
                        os.remove(dst)
                    except OSError:
                        pass
                    raise OTAError('下载内容校验失败（源 %s），已清除坏缓存' % clabel, 'download_sha')
            else:
                ota_log('download: no sha256 in manifest, skipped content hash check', 'WARN')
            ota_log('download: complete %s via %s%s'
                    % (_fmt_b(os.path.getsize(dst)), clabel,
                       (' (after %s)' % ' -> '.join(tried)) if tried else ''))
            return
        except OTACancel:
            raise
        except OTAError as e:
            last = e
            tried.append(clabel)
            ota_log('download: via %s fail code=%s %s' % (clabel, e.code, str(e)[:100]))
    if last and last.code == 'download_sha':
        raise OTAError('所有下载源的包内容校验均失败（网络链路字节错乱），请稍后重试',
                       'download_sha', extra={'tried': tried})
    raise OTAError('下载失败（已依次尝试 %s）：%s' % (' → '.join(tried) or '?', last),
                   last.code if last else 'download_net',
                   extra={'retries': retries})


def _server_self_update(srv_src, info, stage_dir, dst_zip, verify=None):
    """两层 OTA 第二层：用更新包内的 server/server.py 热更服务端自身并原地重启。
    sha256 核对 + 子进程 --selfcheck 试运行（语法编译+模块级代码执行，不绑端口）→
    备份 server.py.bak → 原子替换 → 清理下载缓存/暂存目录 → 写最终 done 状态
    → os.execv 原地重启（Linux 下 PID 不变，cmd/main 的 PID 文件与 app.log 句柄仍有效）。
    重启成功本函数不返回；未通过/失败返回 (False, 中文原因)，调用方按
    「网页已更新、服务端保留原版/待重启」收尾，不影响已换好的 www。"""
    cur = os.path.abspath(__file__)
    try:
        with open(srv_src, 'rb') as f:
            new_data = f.read()
    except OSError as e:
        return False, '读取包内 server.py 失败：%s' % e
    want = str(info.get('serverSha256') or '').split(':')[-1].lower()
    if not want:
        # 清单缺 sha → 服务端内容完整性无法验证：拒绝热更服务端（RCE 防线，2026-12-31 收紧），
        # 网页照常更新；自建/镜像清单务必带 serverSha256
        ota_log('server: manifest has no serverSha256, skip server hot-update (integrity unverifiable)')
        return False, '清单缺少 serverSha256，服务端热更已跳过（仅更新网页）'
    got = hashlib.sha256(new_data).hexdigest()
    if got != want:
        ota_log('server: sha mismatch want=%s got=%s' % (want[:12], got[:12]))
        return False, 'server.py SHA256 校验失败，已保留原版'
    try:
        with open(cur, 'rb') as f:
            cur_data = f.read()
    except OSError as e:
        return False, '读取当前 server.py 失败：%s' % e
    if new_data == cur_data:
        return False, ''  # 服务端与当前一致，无需热更（不算告警）
    py = sys.executable or 'python3'
    try:
        r = subprocess.run([py, srv_src, '--selfcheck'], capture_output=True, timeout=30)
        if r.returncode != 0:
            tail = (r.stderr or b'').decode('utf-8', 'replace').strip().splitlines()[-3:]
            raise RuntimeError(' | '.join(tail) or 'exit %s' % r.returncode)
    except Exception as e:
        ota_log('server: selfcheck failed %s' % e)
        return False, '新 server.py 试运行未通过，已保留原版（%s）' % str(e)[:200]
    bak = cur + '.bak'
    try:
        with open(bak, 'wb') as f:
            f.write(cur_data)
    except OSError as e:
        return False, '备份 server.py.bak 失败：%s' % e
    try:
        tmp = cur + '.new'
        with open(tmp, 'wb') as f:
            f.write(new_data)
        os.replace(tmp, cur)
    except OSError as e:
        return False, '替换 server.py 失败：%s' % e
    ota_log('server: updated, backup=%s, execv restart' % bak)
    shutil.rmtree(stage_dir, ignore_errors=True)
    try:
        os.remove(dst_zip)
    except OSError:
        pass
    # 重启前写最终完成状态：重启后 /api/ota/state 仍返回 done，前端据此刷新页面；
    # pendingVerify → 重启后 _ota_verify_on_boot() 执行一次安装后自检（req：版本/数据验证）
    done = {'stage': 'done', 'pct': 100, 'version': local_web_version(),
            'serverUpdated': True,
            'msg': '更新完成（含服务端），服务已自动重启，刷新页面生效'}
    if verify:
        done['pendingVerify'] = verify
    ota_state(done)
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    try:
        os.execv(py, [py, cur] + sys.argv[1:])
    except Exception as e:
        ota_log('server: execv failed %s' % e)
        return False, 'server.py 已更新但自动重启失败：%s（重启应用后生效）' % str(e)[:200]


def ota_apply_async(download_only=False, source='web'):
    # download_only（2026-12-31，req：远程触发分段）：只下载+校验不入安装段，
    # 完成后 state=ready 等待「安装」指令再次调用（断点缓存命中，秒级进校验换装）。
    # source 记触发来源（web/auto/remote）进日志，便于定位是谁发起的更新。
    if not OTA_RUN.acquire(blocking=False):
        st = ota_state()
        st['msg'] = '已有更新任务进行中，请等待完成或先取消'
        st['busy'] = True
        return st
    OTA_CANCEL.clear()
    threading.Thread(target=_ota_work, args=(download_only, source), daemon=True).start()
    return ota_state({'stage': 'starting', 'pct': 0,
                      'msg': ('开始下载更新包（不安装）' if download_only else '开始更新')})


def _ota_work(download_only=False, source='web'):
    stage = 'prepare'
    try:
        cfg = ota_cfg()
        try:
            with open(os.path.join(OTA_DIR, 'ota_cache.json'), encoding='utf-8') as f:
                info = json.load(f)
        except Exception:
            raise OTAError('没有可用的更新信息，请先「检查更新」', 'no_info')
        asset = info.get('asset') or {}
        min_ver = str(info.get('minVer') or '')
        local = local_web_version()
        if min_ver and ver_tuple(min_ver) > ver_tuple(local):
            raise OTAError('当前版本 %s 低于更新包最低要求 %s，不支持该更新包，请整包升级'
                           % (local, min_ver), 'unsupported')
        ota_log('apply: start local=%s remote=%s mirror=%s source=%s%s'
                % (local, info.get('remote'), bool(info.get('mirror')), source,
                   ' download-only' if download_only else ''))
        stage = 'download'
        _ota_download(cfg, asset, OTA_CANCEL)
        if OTA_CANCEL.is_set():
            raise OTACancel()
        stage = 'verify'
        ota_state({'stage': 'verify', 'pct': 30, 'msg': '校验包完整性'})
        dst = os.path.join(OTA_DIR, 'ota_download.zip')
        size = os.path.getsize(dst)
        sha = (asset.get('sha256') or '').split(':')[-1]
        if sha:
            got = _sha256_file(dst)
            if got != sha:
                try:
                    os.remove(dst)  # 坏缓存必删：否则下次 apply 见「文件已完整」直接再校验再失败（死循环）
                except OSError:
                    pass
                raise OTAError('SHA256 校验失败，坏缓存已清除（文件 %s，期望 %s…，实际 %s…），请重试下载'
                               % (_fmt_b(size), sha[:12], got[:12]), 'verify_failed',
                               extra={'fileSize': size, 'shaExpect': sha, 'shaActual': got})
        try:
            z = zipfile.ZipFile(dst)
        except zipfile.BadZipFile:
            raise OTAError('更新包损坏（不是有效 zip，文件 %s），请重试下载' % _fmt_b(size),
                           'bad_zip', extra={'fileSize': size})
        with z:
            if z.testzip() is not None:
                raise OTAError('更新包内部校验失败（CRC 错误），包已损坏', 'bad_zip',
                               extra={'fileSize': size})
            names = z.namelist()
            if not any(n == 'www/' or n.startswith('www/') for n in names):
                raise OTAError('更新包格式不符：缺少 www/ 目录，当前版本不支持该包', 'bad_format')
            if OTA_CANCEL.is_set():
                raise OTACancel()  # CRC 校验耗时，取消请求到达此处也立即生效
            if download_only:
                # 远程触发「下载」档（2026-12-31）：到此（哈希/zip CRC/包结构）校验全部通过，
                # 停在 ready 等待安装指令；再次 apply 时断点缓存命中秒过下载进安装
                ota_log('apply: download-only done, staged %s for install' % _fmt_b(size))
                ota_state({'stage': 'ready', 'pct': 100,
                           'msg': '更新包已下载并校验通过（%s），等待安装' % _fmt_b(size),
                           'version': str(info.get('version') or info.get('remote') or '')})
                return
            stage = 'extract'
            ota_state({'stage': 'extract', 'pct': 70, 'msg': '解压更新包'})
            unzip_bytes = sum(i.file_size for i in z.infolist())
            _ota_check_disk(int(unzip_bytes * 1.3) + 16 * 1024 * 1024, '解压更新包')
            stage_dir = os.path.join(OTA_DIR, 'ota_stage')
            shutil.rmtree(stage_dir, ignore_errors=True)
            os.makedirs(stage_dir, exist_ok=True)
            try:
                z.extractall(stage_dir)
            except OSError as e:
                raise OTAError('解压失败：%s（目录 %s）' % (e.strerror or e, stage_dir),
                               _os_code(e) if _os_code(e) != 'unknown' else 'extract_failed',
                               extra={'fileSize': size})
        src = os.path.join(stage_dir, 'www')
        if not os.path.isdir(src):
            raise OTAError('更新包解压后没有 www/ 目录', 'bad_format')
        # 结构完整性：缺 index.html/version.txt 的残包换上去就是白屏（发布脚本半路失败）；
        # 此时旧 www 尚未挪走，直接失败零风险（2026-12-31 体检补）
        if not os.path.isfile(os.path.join(src, 'index.html')) \
                or not os.path.isfile(os.path.join(src, 'version.txt')):
            raise OTAError('更新包 www 结构不完整（缺 index.html/version.txt），已保留当前版本',
                           'bad_format')
        stage = 'swap'
        bak = os.path.join(OTA_DIR, 'www_bak')
        ota_state({'stage': 'swap', 'pct': 90, 'msg': '替换 www'})
        if OTA_CANCEL.is_set():
            raise OTACancel()  # 旧目录挪走后不可中断，这是最后一个可取消点
        # 换 www 前给数据留底（req：升级兜底还原源 + 安装后自检的分区基线）：
        # data.json → ota/pre_update_data_<当前版本>.json（轮换保留 3 份），只复制不改动
        local_before = local_web_version()
        snap_name = _data_snapshot(local_before)
        verify = {'from': local_before, 'to': str(info.get('version') or ''),
                  'snapshot': snap_name or '', 'sections': _data_section_names() or []}
        ota_log('swap: %s -> %s (bak %s)' % (src, WWWDIR, bak))
        if os.path.exists(bak):
            shutil.rmtree(bak)
        try:
            os.rename(WWWDIR, bak)  # 旧版整体挪走，秒级切换（静态文件逐请求读取，无需重启）
        except OSError as e:
            raise OTAError('替换失败：旧目录挪走时出错（%s，检查 %s 权限/占用）' % (e.strerror or e, WWWDIR),
                           _os_code(e) if _os_code(e) != 'unknown' else 'swap_failed')
        try:
            os.rename(src, WWWDIR)
        except Exception as e:
            os.rename(bak, WWWDIR)  # 换入失败立即回滚旧版
            ota_log('swap: new dir rename failed, rolled back old www', 'WARN')
            raise OTAError('替换失败：新目录换入出错（%s），已回滚旧版' % (getattr(e, 'strerror', None) or e),
                           _os_code(e) if _os_code(e) != 'unknown' else 'swap_failed')
        # ---- 两层热更第二层：包内带 server/server.py 时热更服务端自身 ----
        stage = 'server'
        srv_src = os.path.join(stage_dir, 'server', 'server.py')
        server_warn = ''
        if os.path.isfile(srv_src):
            ota_state({'stage': 'server', 'pct': 95, 'msg': '检查服务端更新'})
            _updated, server_warn = _server_self_update(srv_src, info, stage_dir, dst,
                                                        verify=verify)
            if _updated:
                return  # 已 execv 自重启，后续代码不会执行（双保险）
        shutil.rmtree(stage_dir, ignore_errors=True)
        try:
            os.remove(dst)
        except OSError:
            pass
        ver = local_web_version()
        msg = '更新完成，刷新页面生效' + ('（服务端：%s）' % server_warn if server_warn else '')
        ota_log('apply: done version=%s%s' % (ver, ' server_warn=%s' % server_warn if server_warn else ''))
        st = {'stage': 'done', 'pct': 100, 'msg': msg, 'version': ver,
              'serverUpdated': False, 'pendingVerify': verify}
        ota_state(st)
    except OTACancel:
        ota_log('apply: cancelled by user')
        ota_state({'stage': 'cancel', 'pct': 0,
                   'msg': '已取消更新（已下载部分保留，再次更新将从断点续传）'})
    except OTAError as e:
        ota_fail(stage, e.code, str(e), e.extra, e.http)
    except Exception as e:
        ota_fail(stage, 'unknown', '更新失败：%s' % e)
    finally:
        OTA_RUN.release()


def ota_recover_www():
    # 断电/进程中断可能卡在「旧目录已挪走、新目录未换入」之间：启动时检测并自动回滚旧版
    bak = os.path.join(OTA_DIR, 'www_bak')
    try:
        if not os.path.isdir(WWWDIR) and os.path.isdir(bak):
            os.rename(bak, WWWDIR)
            ota_log('recover: www missing, restored from www_bak')
    except Exception as e:
        try:
            ota_log('recover: failed %s' % e)
        except Exception:
            pass


def ota_save_cfg(payload):
    prev = ota_cfg()  # 旧值快照（2026-12-31 修复）：原先从正被修改的 cfg 里取「旧值」，
    # autoCheck 那行先执行已覆盖成新值 → 唤醒比较恒相等，只切「定时自动检查」开关不唤醒
    # 调度线程，最长滞后一个旧周期（默认 6h、最大 24h）才生效
    cfg = ota_cfg()
    for k in ('repo', 'proxy', 'channel'):
        if isinstance(payload.get(k), str):
            cfg[k] = payload[k].strip()
    # 自动更新策略（2026-12-31）：逐一白名单校验，非法值静默落默认（不破坏已有配置）
    if 'autoCheck' in payload:
        cfg['autoCheck'] = 1 if payload.get('autoCheck') in (1, True, '1', 'true') else 0
    if 'autoInstall' in payload:
        cfg['autoInstall'] = 'install' if payload.get('autoInstall') == 'install' else 'off'
    old_interval, old_auto = prev.get('checkIntervalH'), prev.get('autoCheck')
    try:
        n = int(payload.get('checkIntervalH'))
        if 1 <= n <= 168:  # 上限 168h：设置页新增「天」单位（7 天=168h），旧值 1-24 兼容
            cfg['checkIntervalH'] = n
    except (TypeError, ValueError):
        pass
    if 'nightOnly' in payload:
        cfg['nightOnly'] = 1 if payload.get('nightOnly') in (1, True, '1', 'true') else 0
    win = str(payload.get('installWindow') or '')
    if _win_ok(win):
        cfg['installWindow'] = win
    tmp = os.path.join(OTA_DIR, 'ota_cfg.json.tmp')
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(OTA_DIR, 'ota_cfg.json'))
    # 调度即时生效（2026-12-31 修复）：检查间隔或开关变化时唤醒定时线程——
    # 旧实现调度线程睡满旧间隔才读到新配置，改小间隔（如 24h→1h）最长滞后 24h。
    # 唤醒后循环立即按新配置检查一轮，再按新间隔重新计时（等效取消旧任务+重注册）。
    if (cfg.get('checkIntervalH'), cfg.get('autoCheck')) != (old_interval, old_auto):
        _OTA_AUTO_WAKE.set()
        ota_log('config: schedule woken, interval %s->%sh autoCheck %s->%s'
                % (old_interval, cfg['checkIntervalH'], old_auto, cfg['autoCheck']))
    ota_log('config: saved autoCheck=%s autoInstall=%s interval=%sh nightOnly=%s win=%s'
            % (cfg['autoCheck'], cfg['autoInstall'], cfg['checkIntervalH'],
               cfg['nightOnly'], cfg['installWindow']))
    return {'ok': True, 'cfg': cfg}


def _win_ok(win):
    # installWindow 合法性：HH:MM-HH:MM 且时分范围有效（修复 99:99 之类畸形值可保存，
    # 致夜间窗口判断形同虚设；2026-12-31）
    m = re.match(r'^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$', str(win or ''))
    return bool(m) and int(m.group(1)) < 24 and int(m.group(2)) < 60 \
        and int(m.group(3)) < 24 and int(m.group(4)) < 60


def _in_window(cfg):
    # 当前本地时间是否落在 installWindow（'HH:MM-HH:MM'，支持跨零点如 '22:00-05:00'）
    win = str(cfg.get('installWindow') or '')
    m = re.match(r'^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$', win)
    if not _win_ok(win):
        return True
    h1, m1, h2, m2 = (int(x) for x in m.groups())
    cur = time.localtime()
    t, a, b = cur.tm_hour * 60 + cur.tm_min, h1 * 60 + m1, h2 * 60 + m2
    if a <= b:
        return a <= t <= b
    return t >= a or t <= b  # 跨零点


def _data_snapshot(local_ver):
    # 更新前数据快照（req：升级兜底还原源）：data.json → ota/pre_update_data_<ver>.json，
    # 轮换保留最近 3 份。只复制不改动业务数据；JSON 结构演进仍由各模块 norm* 幂等兼容，
    # 快照仅作为「数据异常时还原」的最终兜底（/api/ota/restore-data 显式调用）。
    try:
        if not os.path.isfile(DATA_FILE):
            return None
        dst = os.path.join(OTA_DIR, 'pre_update_data_%s.json' % (local_ver or 'unknown'))
        shutil.copy2(DATA_FILE, dst)
        # 轮换按修改时间排新→旧（2026-12-31 修复：原按文件名字典序，版本 2.9.5 与 2.10.0
        # 字典序倒挂，跨位版本升级会误删最新快照、还原选中旧快照）
        snaps = [n for n in os.listdir(OTA_DIR)
                 if n.startswith('pre_update_data_') and n.endswith('.json')]
        snaps.sort(key=lambda n: os.path.getmtime(os.path.join(OTA_DIR, n)), reverse=True)
        for old in snaps[3:]:
            try:
                os.remove(os.path.join(OTA_DIR, old))
            except OSError:
                pass
        return os.path.basename(dst)
    except OSError as e:
        ota_log('snapshot: failed %s' % e)
        return None


def _data_section_names():
    # data.json 的分区名集合（解析失败返回 None，供自检区分「损坏」与「空」）
    try:
        with open(DATA_FILE, encoding='utf-8') as f:
            d = json.load(f)
        return sorted((d.get('sections') or {}).keys())
    except Exception:
        return None


def _ota_verify_on_boot():
    # 安装后启动自检（req：版本/数据完整性验证）：仅当上一轮更新留下 pendingVerify 时执行一次。
    # 覆盖：version.txt=目标版本 / data.json 可解析且分区集合与快照记录一致 / pic 目录在位。
    # 只告警不自动回滚：www 回滚用既有 www_bak（ota_recover_www 兜底），数据还原走
    # /api/ota/restore-data（显式），避免误判时把好数据回滚坏。
    st = ota_state()
    pv = st.get('pendingVerify')
    if not pv:
        return
    ver = local_web_version()
    secs = _data_section_names()
    snap_secs = pv.get('sections') or []
    miss = [s for s in snap_secs if s not in (secs or [])]
    pic_dir = os.path.join(DATA_ROOT, 'pic')
    # pic 目录仅在「存过附件」时才存在：新装无附件 → 目录缺失属正常，只作信息展示不判失败
    # 目标版本兼容（2026-12-31）：2.3.0 及之前的缓存无 version 键 → to 为空串，版本比对恒假；
    # 目标未知时降级为信息展示不判失败，只比数据/附件项
    tgt = str(pv.get('to') or '')
    items = [{'name': 'version', 'ok': (ver == tgt) if tgt else True, 'info': not bool(tgt),
              'detail': ver + ('' if tgt else '（旧版缓存未记录目标版本，跳过比对）')},
             {'name': 'data', 'ok': secs is not None and not miss,
              'detail': ('解析失败' if secs is None
                         else '%d 分区%s' % (len(secs), ('，缺 ' + ','.join(miss)) if miss else ''))},
             {'name': 'pic', 'ok': os.path.isdir(pic_dir), 'info': True, 'detail': pic_dir}]
    ok = all(i['ok'] for i in items if not i.get('info'))
    st2 = dict(st)
    st2.pop('pendingVerify', None)  # 只执行一次
    st2['verify'] = {'ok': ok, 'ts': int(time.time()), 'from': pv.get('from'),
                     'to': pv.get('to'), 'items': items}
    tmp = ota_state_file() + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(st2, f, ensure_ascii=False)
        os.replace(tmp, ota_state_file())
    except OSError:
        pass
    ota_log('verify: %s from=%s to=%s %s' % ('ok' if ok else 'FAIL', pv.get('from'),
                                             pv.get('to'),
                                             json.dumps(items, ensure_ascii=False)),
            'INFO' if ok else 'ERR')


_OTA_AUTO_WAKE = threading.Event()  # 策略保存后 set() 唤醒调度线程，立即按新间隔/开关执行


def _ota_auto_loop():
    # 定时自动检查/自动安装（req 自动更新）：后台 daemon 线程，启动 2 分钟后首查，
    # 之后按 checkIntervalH 循环。检查只读 Release（写缓存+提示，不下载）；
    # autoInstall='install' 且通过闸门（夜间窗口/磁盘充足/锁空闲/无手动任务）时，
    # 复用与手动更新完全相同的 ota_apply_async 全链路（锁/取消/错误分类/回滚全继承）。
    # 任何异常只记日志并等下一轮，绝不重试风暴；策略默认全关，未开启时本线程近零开销。
    # 改间隔立即生效（2026-12-31 修复）：旧实现 sleep 整个旧间隔，改小后（如 24h→1h）
    # 最长滞后一个旧周期才生效；现在 ota_save_cfg 保存间隔/开关变化时 set() 本 Event，
    # wait 立即返回 → 循环顶部重读 cfg 按新配置执行（并立即检查一次），随后 clear()
    # 防止 Event 残留 set 态导致 wait 空转烧 CPU。
    time.sleep(120)
    while True:
        cfg = ota_cfg()
        if cfg.get('autoCheck'):
            try:
                r = ota_check(trigger='auto')
                if r.get('update'):
                    a = r.get('asset') or {}
                    ota_log('auto-check: update %s (size %s)' % (r.get('remote'), a.get('size')))
                    ota_state({'available': {'version': r.get('remote'),
                                             'notes': (r.get('notes') or '')[:200],
                                             'size': a.get('size'),
                                             'publishedAt': r.get('publishedAt')}})
                    # 自动安装闸门（2026-12-31 收紧）：清单必须带 sha256（无校验和的包不自动换包，
                    # 手动更新不受限）；再加夜间窗口判断。锁占用交由 ota_apply_async 内部一次性
                    # 获取并回传 busy（2026-12-31 修复 TOCTOU：原先先 acquire 探测再 release，
                    # 真正加锁在 apply 内，间隙手动任务可插队 → auto 静默失败且日志有无痕 start）
                    gate = cfg.get('autoInstall') == 'install' \
                        and bool(str(a.get('sha256') or '').strip()) \
                        and (not cfg.get('nightOnly') or _in_window(cfg))
                    if gate:
                        # 与手动链路同口径的磁盘预检：解压后约 1.3 倍 + 16MB 余量
                        try:
                            _ota_check_disk(int(a.get('size') or 0) * 2 + 16 * 1024 * 1024,
                                            '自动安装')
                            st = ota_apply_async(source='auto')
                            if st.get('busy'):
                                ota_log('auto-install: busy, wait next round')
                            else:
                                ota_log('auto-install: start (window ok)')
                        except OTAError as e:
                            ota_log('auto-install: skipped (%s)' % e, 'WARN')
                    elif cfg.get('autoInstall') == 'install':
                        ota_log('auto-install: out of window / sha missing, wait next round')
                else:
                    st = ota_state()
                    if st.get('available'):
                        ota_state({'available': None})  # 远端已无更新（或已装上），清提示
            except Exception as e:
                ota_log('auto-check: fail %s' % str(e)[:120], 'ERR')
        else:
            st = ota_state()
            if st.get('nextCheckAt'):
                ota_state({'nextCheckAt': None})  # 自动检查已关闭，清掉「下次检测」展示
        if cfg.get('autoCheck'):
            # 下次检测时间落盘（req：设置页展示；无论本轮成败，按当前间隔推进）
            ota_state({'nextCheckAt': int((time.time()
                        + max(1, int(cfg.get('checkIntervalH') or 6)) * 3600) * 1000)})
        # Event.wait 可被策略保存打断（set()）；返回 True = 配置变更唤醒，记日志便于排查；
        # 超时返回 False = 正常到点轮询。daemon 线程随进程退出。
        if _OTA_AUTO_WAKE.wait(max(1, int(cfg.get('checkIntervalH') or 6)) * 3600):
            _OTA_AUTO_WAKE.clear()
            ota_log('auto-check: schedule woken (config changed), apply new interval=%sh'
                    % (ota_cfg().get('checkIntervalH') or 6))


def ota_restore_data():
    # 运维接口（显式 POST，req：数据兜底还原）：从最近一份更新前快照还原 data.json。
    # 还原前先验证快照可解析；当前 data.json 先留底 .pre-restore-<时间>；服务端每次请求
    # 都重新 load_state()，覆盖后立即生效，无需重启。还原成功自动解除损坏隔离标志。
    global _DATA_CORRUPT
    try:
        snaps = [n for n in os.listdir(OTA_DIR)
                 if n.startswith('pre_update_data_') and n.endswith('.json')]
        # 取「最近一份」按修改时间而非文件名（同 _data_snapshot：字典序跨位版本会选错快照）
        snaps.sort(key=lambda n: os.path.getmtime(os.path.join(OTA_DIR, n)), reverse=True)
    except OSError:
        snaps = []
    if not snaps:
        return {'ok': False, 'err': '没有可用的更新前数据快照'}
    src = os.path.join(OTA_DIR, snaps[0])
    try:
        with open(src, encoding='utf-8') as f:
            json.load(f)  # 还原前先验证快照本身可解析，不拿坏快照盖好数据
    except Exception as e:
        return {'ok': False, 'err': '快照损坏：%s' % e}
    bak = DATA_FILE + '.pre-restore-' + time.strftime('%Y%m%d-%H%M%S')
    try:
        if os.path.exists(DATA_FILE):
            shutil.copy2(DATA_FILE, bak)
        shutil.copy2(src, DATA_FILE)
    except OSError as e:
        return {'ok': False, 'err': str(e)}
    _DATA_CORRUPT = False
    ota_log('restore-data: %s -> data.json (bak %s)' % (src, os.path.basename(bak)))
    return {'ok': True, 'restored': snaps[-1], 'bak': os.path.basename(bak)}


def _ensure_dir(path):
    # 目录可创建且可读写返回 True（试写探针文件验证真实权限）
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, '.probe')
        with open(probe, 'w') as f:
            f.write('ok')
        os.remove(probe)
        return True
    except Exception:
        return False


# 数据目录：探测式择优（v1.2.0）。实测飞牛文件管理器「应用文件」区的物理基址是
# /volN/@appshare/<app>（data-share 声明创建，目录名=appname），规范文档写的 @appdata
# 与实际不符。按下列优先级逐个做写探针，选第一个可写的；全部失败回落 /tmp 保证启动。
# 探测明细记入 DATA_ROOT_DETAIL，/api/debug 可查。
APPSHARE_DIR = '/vol1/@appshare/' + APP  # 「应用文件」区目录（用户可直接备份）
SHARE_DIR = os.path.join(APPDEST, 'shares', 'mini-family')  # 安装目录兜底（必可写）
DATA_CANDIDATES = [
    ('appshare', APPSHARE_DIR),
    ('pkgvar', PKGVAR),
    ('appdest-shares', SHARE_DIR),
    ('legacy-var', '/var/apps/mini-family/var'),
]
DATA_ROOT_DETAIL = []
DATA_ROOT = None
_ENV_DATA = os.environ.get('XJ_DATA_ROOT')  # 测试/调试注入：强制指定数据目录，跳过探测
if _ENV_DATA and _ensure_dir(_ENV_DATA):
    DATA_ROOT = _ENV_DATA
    DATA_ROOT_DETAIL.append({'name': 'env', 'path': _ENV_DATA, 'writable': True})
for _name, _dir in DATA_CANDIDATES:
    _ok = _ensure_dir(_dir)
    DATA_ROOT_DETAIL.append({'name': _name, 'path': _dir, 'writable': _ok})
    if _ok and DATA_ROOT is None:
        DATA_ROOT = _dir
if DATA_ROOT is None:
    DATA_ROOT = '/tmp/mini-family-data'
    _ensure_dir(DATA_ROOT)
    DATA_ROOT_DETAIL.append({'name': 'tmp', 'path': DATA_ROOT, 'writable': True})
DATA_SUB = os.path.join(DATA_ROOT, 'data')  # 业务数据（data.json）
OTA_DIR = os.path.join(DATA_ROOT, 'ota')    # 热更全套：配置/状态/日志/下载缓存/www 备份/暂存
LOG_DIR = os.path.join(DATA_ROOT, 'logs')   # 运行日志与 PID（cmd/main 写 app.log/app.pid）
DATA_ROOT_DETAIL.append({'name': 'data', 'path': DATA_SUB, 'writable': _ensure_dir(DATA_SUB)})
DATA_ROOT_DETAIL.append({'name': 'ota', 'path': OTA_DIR, 'writable': _ensure_dir(OTA_DIR)})
DATA_ROOT_DETAIL.append({'name': 'logs', 'path': LOG_DIR, 'writable': _ensure_dir(LOG_DIR)})
DATA_FILE = os.path.join(DATA_SUB, 'data.json')


def reorganize_data_dirs():
    # v2.1.10 目录规范化：把历史版本散在数据目录根的文件/目录归位到 data/ ota/ logs/
    # （幂等；旧位置存在且新位置不存在才搬。「应用文件」区根下从此只剩分类目录，
    # 便于用户整目录备份：业务数据+快照→data/，OTA 全套→ota/，运行日志/PID→logs/）
    pairs = [
        (os.path.join(DATA_ROOT, 'data.json'), DATA_FILE),
        (os.path.join(DATA_ROOT, 'databak'), os.path.join(DATA_SUB, 'bak')),
        (os.path.join(DATA_ROOT, 'ota_cfg.json'), os.path.join(OTA_DIR, 'ota_cfg.json')),
        (os.path.join(DATA_ROOT, 'ota_cache.json'), os.path.join(OTA_DIR, 'ota_cache.json')),
        (os.path.join(DATA_ROOT, 'ota_state.json'), os.path.join(OTA_DIR, 'ota_state.json')),
        (os.path.join(DATA_ROOT, 'ota_update.log'), os.path.join(OTA_DIR, 'ota_update.log')),
        (os.path.join(DATA_ROOT, 'ota_download.zip'), os.path.join(OTA_DIR, 'ota_download.zip')),
        (os.path.join(DATA_ROOT, 'www_bak'), os.path.join(OTA_DIR, 'www_bak')),
        (os.path.join(DATA_ROOT, 'ota_stage'), os.path.join(OTA_DIR, 'ota_stage')),
        (os.path.join(DATA_ROOT, 'app.log'), os.path.join(LOG_DIR, 'app.log')),
        (os.path.join(DATA_ROOT, 'app.pid'), os.path.join(LOG_DIR, 'app.pid')),
    ]
    for old, new in pairs:
        try:
            if os.path.exists(old) and not os.path.exists(new):
                os.makedirs(os.path.dirname(new), exist_ok=True)
                os.replace(old, new)
        except OSError:
            pass
# 历史数据路径：启动时发现候选位置里有 data.json 而选定位置没有则自动搬迁（幂等）。
MIGRATE_FILES = [os.path.join(d, 'data.json') for _, d in DATA_CANDIDATES] + [
    '/var/apps/mini-family/var/data.json',
]


def migrate_legacy_data():
    # 新位置已有数据则不动；否则把找到的第一个旧文件搬过来
    if os.path.exists(DATA_FILE):
        return None
    os.makedirs(DATA_ROOT, exist_ok=True)
    seen = set()
    for src in MIGRATE_FILES:
        key = os.path.abspath(src)
        if key == os.path.abspath(DATA_FILE) or key in seen:
            continue
        seen.add(key)
        if os.path.exists(src):
            try:
                shutil.move(src, DATA_FILE)
                print('migrated legacy data %s -> %s' % (src, DATA_FILE), flush=True)
                return src
            except Exception as e:
                print('legacy migrate failed: %s' % e, flush=True)
    return None


def seed_ota_cfg():
    # 随包预置默认 OTA 源（fpk/app/ota_cfg.default.json，build-fpk.ps1 生成）：
    # 1) 数据目录还没有 ota_cfg.json → 拷入默认；
    # 2) 已有配置但 proxy 键缺失或为空（2.1.0 之前的旧配置）→ 只补 proxy 默认镜像，
    #    其余字段一律不动（网页端改过的 repo/channel 保留）。proxy 明确配置过的视为
    #    用户意愿，不改。生效无需重启：每次检查/更新都重新读 ota_cfg.json。
    dst = os.path.join(OTA_DIR, 'ota_cfg.json')
    default = {'repo': 'zhujiang95/mini-family', 'proxy': 'https://ghfast.top/', 'channel': 'stable'}
    src = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'ota_cfg.default.json')
    if os.path.exists(src):
        try:
            with open(src, encoding='utf-8') as f:
                default.update(json.load(f))
        except Exception:
            pass
    if not os.path.exists(dst):
        try:
            shutil.copyfile(src, dst)
            print('ota config seeded: %s' % default.get('repo', ''), flush=True)
        except OSError as e:
            print('ota config seed failed: %s' % e, flush=True)
        return
    # 旧配置自愈：缺 proxy 或 proxy 为空 → 补默认镜像
    try:
        with open(dst, encoding='utf-8-sig') as f:
            cur = json.load(f)
    except Exception as e:
        # 文件损坏（非 JSON/BOM/截断）：备份为 .bad-<时间> 后重置为默认，保证 OTA 可用
        bad = dst + '.bad-' + time.strftime('%Y%m%d-%H%M%S')
        try:
            os.replace(dst, bad)
            shutil.copyfile(src, dst)
            print('ota config broken (%s), reset to default: %s' % (e, bad), flush=True)
        except OSError as e2:
            print('ota config reset failed: %s' % e2, flush=True)
        return
    if not isinstance(cur, dict) or 'proxy' in cur:
        return
    # 2026-12-31 修复：只补「键缺失」的旧配置；proxy 显式空串 = 用户选择直连，
    # 原实现按 cur.get('proxy') 判空会把它当缺失，每次重启复活镜像违背用户意愿
    cur['proxy'] = default.get('proxy', 'https://ghfast.top/')
    tmp = dst + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(cur, f, ensure_ascii=False, indent=2)
        os.replace(tmp, dst)
        print('ota config proxy filled: %s' % cur['proxy'], flush=True)
    except OSError as e:
        print('ota config proxy fill failed: %s' % e, flush=True)


def sync_installers():
    # 安装包归档：www/apk 下的 *.apk/*.fpk → <数据目录>/installers/，只保留最新。
    # 同名同字节数跳过，新版本覆盖；归档目录里不在当前包内的旧文件直接删除
    # （历史版本不沉淀 NAS，需要时从构建机 dist/GitHub 找）。任何失败静默吞掉。
    src_dir = os.path.join(WWWDIR, 'apk')
    dst_dir = os.path.join(DATA_ROOT, 'installers')
    try:
        names = [n for n in os.listdir(src_dir)
                 if n.lower().endswith(('.apk', '.fpk')) and not n.endswith('.tmp')]
    except OSError:
        return [], []
    if not _ensure_dir(dst_dir):
        return [], []
    copied = []
    for n in names:
        src, dst = os.path.join(src_dir, n), os.path.join(dst_dir, n)
        try:
            if os.path.isfile(dst) and os.path.getsize(dst) == os.path.getsize(src):
                continue
            shutil.copy2(src, dst)
            copied.append(n)
        except OSError:
            continue
    removed = []
    try:
        keep = set(names)
        for n in os.listdir(dst_dir):
            if n not in keep:
                os.remove(os.path.join(dst_dir, n))
                removed.append(n)
    except OSError:
        pass
    return copied, removed


def scan_storage_dirs():
    # 只读扫描各存储空间（<=4 层深），定位所有名为 mini-family 的目录及
    # 含 data.json 的目录——用于核对飞牛「应用文件」区目录的真实物理路径。
    hits = []
    scanned = [0]
    LIMIT = 30000
    SKIP = {'@docker', 'docker', '@tmp', 'tmp', '@Recycle', '@recycle', 'node_modules', '.git'}

    def probe(base):
        for dirpath, dirnames, filenames in os.walk(base):
            rel = os.path.relpath(dirpath, base)
            depth = 0 if rel == '.' else rel.count(os.sep) + 1
            if depth > 4:
                dirnames[:] = []
                continue
            scanned[0] += len(filenames) + 1
            if scanned[0] > LIMIT or len(hits) >= 40:
                dirnames[:] = []
                continue
            bn = os.path.basename(dirpath)
            dirnames[:] = [d for d in dirnames if d not in SKIP]
            if bn == 'mini-family' or 'data.json' in filenames:
                try:
                    finfo = {f: os.path.getsize(os.path.join(dirpath, f)) for f in filenames[:20]}
                except Exception:
                    finfo = filenames[:20]
                hits.append({'path': dirpath, 'files': finfo})
                if bn == 'mini-family':
                    dirnames[:] = []  # 命中目标目录后不再深入

    for base in ('/vol1', '/vol2', '/vol3', '/vol01', '/vol02', '/vol03'):
        if os.path.isdir(base):
            try:
                probe(base)
            except Exception as e:
                hits.append({'path': base, 'err': str(e)})
    return {'scanned_entries': scanned[0], 'hits': hits}


LOCK = threading.Lock()
WEATHER_LOCK = threading.Lock()
WEATHER_CACHE = {}   # (lat, lon) -> (ts_ms, payload)
WEATHER_TTL = 30 * 60 * 1000

# 迁移源：NAS 本机旧应用（host, port, expect_app, 分区前缀）
MIGRATE_SOURCES = [
    ('127.0.0.1', 8080, 'web-calendar', 'cal.'),
    ('127.0.0.1', 8093, 'minifamily', 'tree.'),
]


def normalize(state):
    # 兼容可能的历史格式：{sections:{name:{seq,ts,ver,data}}} → 校验后返回
    if not isinstance(state, dict):
        return None
    secs = {}
    if isinstance(state.get('sections'), dict):
        for name, s in state['sections'].items():
            if isinstance(s, dict) and 'data' in s:
                secs[str(name)] = {
                    'seq': int(s.get('seq') or 1),
                    'ts': int(s.get('ts') or 0),
                    'ver': str(s.get('ver') or ''),
                    'data': s.get('data')
                }
    if not secs:
        return None
    return {'app': APP, 'sections': secs}


_DATA_CORRUPT = False  # data.json 损坏已隔离标志：置位后拒绝一切写入，防止空数据静默覆盖


def load_state():
    # 损坏保护（2026-12-31 体检）：主文件存在但解析失败/格式非法 → 一次性改名
    # .corrupt-<时间> 留底并置位 _DATA_CORRUPT，写接口随后拒绝写入（503）。
    # 堵住「解析失败返回空 state → 下一次设备推送把仅含单分区的空数据原子写回主文件，
    # 其余全部分区静默消失」的丢数据链。恢复：从 .corrupt-* 或 data/bak/ 快照找回
    # data.json 后重启服务；或 POST /api/ota/restore-data 用更新前快照覆盖（成功自动复位）。
    global _DATA_CORRUPT
    try:
        with open(DATA_FILE, 'r', encoding='utf-8') as f:
            state = normalize(json.load(f))
        if state:
            return state
        raise ValueError('data.json 内容为空或格式非法')
    except FileNotFoundError:
        return {'app': APP, 'sections': {}}
    except Exception as e:
        if os.path.exists(DATA_FILE):
            bad = DATA_FILE + '.corrupt-' + time.strftime('%Y%m%d-%H%M%S')
            try:
                os.replace(DATA_FILE, bad)
                ota_log('DATA: data.json unreadable (%s), quarantined as %s; writes rejected until restored'
                        % (str(e)[:120], os.path.basename(bad)))
            except OSError:
                ota_log('DATA: data.json unreadable (%s), quarantine rename failed' % str(e)[:120])
            _DATA_CORRUPT = True
        return {'app': APP, 'sections': {}}


def save_state(state):
    os.makedirs(DATA_ROOT, exist_ok=True)
    tmp = DATA_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(state, f, ensure_ascii=False)
    os.replace(tmp, DATA_FILE)  # 原子替换，避免写一半被读到


SNAPSHOT_KEEP = 3              # 数据快照保留份数：只留最近 3 次
DATABAK_DIR = os.path.join(DATA_SUB, 'bak')  # 数据快照统一放 data/bak/（与业务数据同区）


def _prune_baks():
    # databak/ 里只保留最近 SNAPSHOT_KEEP 份快照，多余的最旧先删
    try:
        baks = sorted(f for f in os.listdir(DATABAK_DIR) if f.startswith('data.json.bak-'))
        for old in baks[:-SNAPSHOT_KEEP]:
            try:
                os.remove(os.path.join(DATABAK_DIR, old))
            except OSError:
                pass
    except OSError:
        pass


def _bak_list():
    # databak/ 快照清单（新→旧）：/api/debug 展示用
    try:
        out = []
        for n in sorted((f for f in os.listdir(DATABAK_DIR) if f.startswith('data.json.bak-')),
                        reverse=True):
            p = os.path.join(DATABAK_DIR, n)
            out.append({'name': n, 'size': os.path.getsize(p)})
        return out
    except OSError:
        return []


def migrate_legacy_baks():
    # 旧版快照散在数据目录根（data.json.bak-*）：启动时一次性挪进 databak/ 并按份数裁剪
    try:
        legacy = sorted(f for f in os.listdir(DATA_ROOT) if f.startswith('data.json.bak-'))
        if not legacy:
            return
        if not _ensure_dir(DATABAK_DIR):
            return
        moved = 0
        for n in legacy:
            try:
                os.replace(os.path.join(DATA_ROOT, n), os.path.join(DATABAK_DIR, n))
                moved += 1
            except OSError:
                pass
        if moved:
            _prune_baks()
            print('legacy data backups moved to data/bak/: %d' % moved, flush=True)
    except OSError:
        pass


_LAST_SNAP_TS = [0.0]  # 快照节流：60s 内的连续推送不重复留底（防高频同步写放大；滚动 3 份仍兜底）


def snapshot_before_import(state):
    """写入分区前快照当前数据 → <DATA_ROOT>/data/bak/data.json.bak-<时间>，保留最近 SNAPSHOT_KEEP 份。
    任何分区写入（含设备端同步推送）都会先留底，误导入可从这里整包恢复。
    60 秒节流：防抖推送高频触发时每次都全量 dump 整个 data.json 写放大明显，
    同分钟内的后续推送视为同一基线（其内容与首份快照差异极小）。"""
    try:
        if not (state.get('sections') or {}):
            return None
        if time.time() - _LAST_SNAP_TS[0] < 60:
            return None
        if not _ensure_dir(DATABAK_DIR):
            return None
        # 文件名带毫秒：同一秒内连续推送也各成一份，不互相覆盖
        name = 'data.json.bak-' + time.strftime('%Y%m%d-%H%M%S') + '-%03d' % (int(time.time() * 1000) % 1000)
        path = os.path.join(DATABAK_DIR, name)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(state, f, ensure_ascii=False)
        _prune_baks()
        _LAST_SNAP_TS[0] = time.time()
        return 'data/bak/' + name
    except OSError:
        return None


def fetch_remote_sections(url, expect_app):
    with urllib.request.urlopen(url, timeout=5) as r:
        st = json.loads(r.read().decode('utf-8'))
    app = st.get('app')
    if app != expect_app:
        raise ValueError('remote app is %r, expect %r' % (app, expect_app))
    secs = st.get('sections')
    return secs if isinstance(secs, dict) else {}


def do_migrate():
    migrated, skipped, errors = {}, [], []
    global _DATA_CORRUPT
    with LOCK:
        state = load_state()
        if _DATA_CORRUPT:
            return {'ok': False, 'err': 'data.json 损坏已隔离，迁移暂停；请先恢复数据文件'}
        for host, port, expect_app, prefix in MIGRATE_SOURCES:
            try:
                remote = fetch_remote_sections('http://%s:%d/api/data' % (host, port), expect_app)
            except Exception as e:
                errors.append({'source': '%s:%d' % (host, port), 'err': str(e)})
                continue
            for name, s in remote.items():
                if not isinstance(s, dict) or 'data' not in s:
                    continue
                target = prefix + str(name)
                prev = state['sections'].get(target)
                if prev and int(prev.get('seq') or 0) > 0:
                    skipped.append(target)  # 幂等：已有数据不覆盖
                    continue
                seq = int(s.get('seq') or 1)
                state['sections'][target] = {
                    'seq': seq,  # 沿用远端 seq，客户端 seq 语义连续
                    'ts': int(s.get('ts') or 0),
                    'ver': str(s.get('ver') or ''),
                    'data': s.get('data')
                }
                migrated[target] = seq
        if migrated:
            save_state(state)
    return {'ok': True, 'migrated': migrated, 'skipped': skipped, 'errors': errors}


def fetch_weather(lat, lon):
    key = (lat, lon)
    now = int(time.time() * 1000)
    with WEATHER_LOCK:
        hit = WEATHER_CACHE.get(key)
        if hit and now - hit[0] < WEATHER_TTL:
            return hit[1]
    url = ('https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s'
           '&current_weather=true&daily=temperature_2m_max,temperature_2m_min'
           '&timezone=auto&forecast_days=1') % (lat, lon)
    with urllib.request.urlopen(url, timeout=10) as r:
        d = json.loads(r.read().decode('utf-8'))
    cw = d.get('current_weather') or {}
    daily = d.get('daily') or {}
    payload = {
        'ok': bool(cw),
        'code': cw.get('weathercode'),
        'temp': cw.get('temperature'),
        'tmax': (daily.get('temperature_2m_max') or [None])[0],
        'tmin': (daily.get('temperature_2m_min') or [None])[0]
    }
    with WEATHER_LOCK:
        WEATHER_CACHE[key] = (now, payload)
    return payload


# ---------- 照片书：照片根目录 / 路径防穿越 / 列举 / 缩略图 ----------
SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
PHOTO_EXTS = {'.jpg', '.jpeg', '.png', '.webp', '.gif'}  # 照片扩展名白名单
PHOTO_LIST_DEFAULT = 2000  # /api/photos 默认返回上限
PHOTO_LIST_MAX = 5000      # ?limit= 可调上限


def photos_root():
    # 照片根目录：优先 server.py 同目录 photos_root.txt 首行（单行绝对路径，改配置无需重启）；
    # 文件缺失/内容非法 → 用 <server.py目录>/photos 并自动创建。
    try:
        with open(os.path.join(SERVER_DIR, 'photos_root.txt'), 'r', encoding='utf-8-sig') as f:
            line = f.readline().strip()
        if line and os.path.isabs(line):
            return line
    except Exception:
        pass
    root = os.path.join(SERVER_DIR, 'photos')
    try:
        os.makedirs(root, exist_ok=True)
    except Exception:
        pass
    return root


def norm_photo_rel(rel):
    # 相对路径规范化：去首尾空白与斜杠、统一 '/' 分隔、忽略空段与 '.'；
    # 任一路径段为 '..' → 返回 None（调用方回 400，防目录穿越）
    rel = (rel or '').strip().strip('/\\')
    segs = []
    for seg in rel.replace('\\', '/').split('/'):
        if seg in ('', '.'):
            continue
        if seg == '..':
            return None
        segs.append(seg)
    return '/'.join(segs)


def resolve_photo_path(root, rel):
    # root + rel 拼出绝对路径，并确认仍落在 root 内（防穿越双保险）；越界返回 None
    root = os.path.abspath(root)
    full = os.path.abspath(os.path.join(root, rel))
    try:
        if os.path.commonpath([root, full]) != root:
            return None
    except ValueError:  # Windows 跨盘符等极端情形
        return None
    return full


def list_photos(root, rel, limit):
    # 列举 root/rel 一层：照片（白名单扩展名 + 毫秒 mtime + 字节大小）与子目录名（不递归）。
    # 目录不可读返回 None（调用方回 404）；单个条目失效跳过。
    base = resolve_photo_path(root, rel)
    if not base:
        return None
    dirs, photos = [], []
    try:
        with os.scandir(base) as it:
            for e in it:
                try:
                    if e.is_dir(follow_symlinks=False):
                        dirs.append({'name': e.name})
                        continue
                    if not e.is_file(follow_symlinks=False):
                        continue
                    if os.path.splitext(e.name)[1].lower() not in PHOTO_EXTS:
                        continue
                    st = e.stat(follow_symlinks=False)
                    photos.append({
                        'name': e.name,
                        'src': (rel + '/' + e.name) if rel else e.name,
                        'ts': int(st.st_mtime * 1000),  # 毫秒时间戳，前端按年月分组
                        'size': st.st_size,
                    })
                except OSError:
                    continue
    except OSError:
        return None
    dirs.sort(key=lambda d: d['name'])
    photos.sort(key=lambda p: p['name'])
    return dirs, photos[:limit]


# ---------- 统一文件服务 ----------
FILE_EXTS = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic', '.heif',
             '.pdf', '.txt', '.csv'}


def file_root():
    root = os.path.join(DATA_ROOT, 'pic')
    _ensure_dir(root)
    return root


def save_file(rel, data):
    # rel 必须以 pic/ 开头且扩展名在白名单；落盘时剥掉 pic/ 前缀拼到 DATA_ROOT/pic 下
    # （与 GET /pic/<path> 的读取路径一致：读侧也是剥前缀 + file_root()），原子写返回绝对路径
    rel = norm_photo_rel(rel)
    if not rel or not rel.startswith('pic/'):
        return None
    if os.path.splitext(rel)[1].lower() not in FILE_EXTS:
        return None
    sub = rel[len('pic/'):]
    full = resolve_photo_path(file_root(), sub)
    if not full:
        return None
    _ensure_dir(os.path.dirname(full))
    # tmp 名带 pid+毫秒：同一路径并发上传时固定 .tmp 名会互相踩踏（A replace 走 B 写一半的 tmp）
    tmp = '%s.%d.%d.tmp' % (full, os.getpid(), int(time.time() * 1000) % 1000000)
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, full)
    return full


def pic_stats():
    root = file_root()
    total, size = 0, 0
    for dp, _dn, fn in os.walk(root):
        for f in fn:
            if f.endswith('.tmp'):
                continue
            total += 1
            try:
                size += os.path.getsize(os.path.join(dp, f))
            except OSError:
                pass
    return {'dir': root, 'files': total, 'bytes': size}


def make_photo_thumb(data, th):
    # PIL 缩略图：EXIF 方向摆正 + RGB + 最长边缩到 th，输出 JPEG q=80。
    # NAS 环境可能无 PIL：函数内导入，任何异常返回 None（调用方回退原图字节）。
    try:
        from PIL import Image, ImageOps
        img = Image.open(io.BytesIO(data))
        img = ImageOps.exif_transpose(img)  # 手机照片按 EXIF 摆正方向
        if img.mode != 'RGB':
            img = img.convert('RGB')
        img.thumbnail((th, th))  # 等比缩放，最长边 ≤ th
        buf = io.BytesIO()
        img.save(buf, 'JPEG', quality=80)
        return buf.getvalue()
    except Exception:
        return None


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WWWDIR, **kwargs)

    def end_headers(self):
        # /api/photo 与 /pic 字节流走浏览器长缓存（在 do_GET 里单独发 public, max-age=86400），
        # 其余响应仍 no-cache，保证设置与数据接口即时生效
        if getattr(self, 'path', '').split('?')[0] not in ('/api/photo',) \
                and not getattr(self, 'path', '').startswith('/pic/'):
            self.send_header('Cache-Control', 'no-cache')
        # CORS：允许 APK（file:// 来源 origin=null）与局域网内跨源页面访问
        self.send_header('Access-Control-Allow-Origin', '*')
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write('%s - %s\n' % (self.address_string(), fmt % args))

    def _same_origin_safe(self):
        # CSRF 防护（2026-12-31 体检）：浏览器跨站 POST 必带 Origin 头，恶意网页驱动的写请求
        # （清空数据 / 改 OTA 配置后触发自更新）在此被拒。放行：无 Origin（curl/NAS 本机脚本）、
        # Origin: null（APK file:// WebView）、与 Host 同源（本服务托管的管理页/模块页）。
        origin = (self.headers.get('Origin') or '').strip()
        if not origin or origin == 'null':
            return True
        host = (self.headers.get('Host') or '').strip()
        return origin in ('http://' + host, 'https://' + host)

    def _ota_write_authed(self, payload=None):
        # OTA 写操作鉴权闸门（req：APP 远程触发鉴权，2026-12-31）：
        #   与 Host 同源的浏览器请求 → 直接放行（NAS 网页端体验零变化）；
        #   无 Origin（本机脚本）与 Origin:null（APK file:// / 远端工具）→ 必须携带匹配的
        #   远程授权码（body.token 或 ?token=）。跨源浏览器请求已被 _same_origin_safe 拒，
        #   到不了这里。授权码只读不写，比对用恒时比较防时序侧信道。
        origin = (self.headers.get('Origin') or '').strip()
        if origin and origin != 'null':
            host = (self.headers.get('Host') or '').strip()
            return origin in ('http://' + host, 'https://' + host)
        tok = str((payload or {}).get('token') or '')
        if not tok:
            from urllib.parse import urlparse as _u, parse_qs as _q
            tok = (_q(_u(self.path).query).get('token') or [''])[0]
        want = ota_token()
        if not tok or len(tok) != len(want):
            return False
        diff = 0  # 恒时比较（普通 == 提前返回存在理论上的时序侧信道）
        for a, b in zip(tok, want):
            diff |= ord(a) ^ ord(b)
        return diff == 0

    def send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        # 预检请求：跨源 POST application/json 前浏览器/WebView 会先发 OPTIONS
        self.send_response(204)
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Access-Control-Max-Age', '86400')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def read_body(self):
        length = int(self.headers.get('Content-Length') or 0)
        if length <= 0 or length > MAX_BODY:
            return None
        return self.rfile.read(length)

    def body_json(self):
        # body 解析为 JSON（失败/空返回 None）；供鉴权闸门取 body.token
        raw = self.read_body()
        if not raw:
            return None
        try:
            return json.loads(raw.decode('utf-8'))
        except Exception:
            return None

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/version.json':
            sync_installers()  # 手机热更新检查时顺带归档 www/apk 安装包（失败不影响响应）
        if path == '/api/data':
            with LOCK:
                state = load_state()
            if _DATA_CORRUPT:
                state['corrupt'] = True  # 提示前端：数据文件损坏已隔离（写请求将被拒绝）
            return self.send_json(200, state)
        if path == '/api/file':
            return self.send_error(405)  # 文件上传仅 POST
        if path.startswith('/pic/'):
            # 统一文件服务：按相对路径回文件字节（客户端从 JSON 元数据取 relPath）
            from urllib.parse import unquote
            rel = norm_photo_rel(unquote(path[len('/pic/'):]))
            if not rel:
                return self.send_json(400, {'ok': False, 'err': "路径段不可含 '..'"})
            found = resolve_photo_path(file_root(), rel)
            if not found or not os.path.isfile(found):
                return self.send_json(404, {'ok': False, 'err': '文件不存在'})
            try:
                with open(found, 'rb') as f:
                    data = f.read()
            except OSError as e:
                return self.send_json(404, {'ok': False, 'err': str(e)})
            ctype = mimetypes.guess_type(found)[0] or 'application/octet-stream'
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'public, max-age=86400')
            self.end_headers()
            self.wfile.write(data)
            return None
        if path == '/api/debug':
            # 诊断数据落盘位置（应用文件区找不到 mini-family 目录时核对用）
            with LOCK:
                secs = load_state().get('sections') or {}
            scan = None
            from urllib.parse import urlparse as _uq, parse_qs as _pq
            if _pq(_uq(self.path).query).get('scan'):
                scan = scan_storage_dirs()
            _inst_dir = os.path.join(DATA_ROOT, 'installers')
            try:
                _installers = {n: os.path.getsize(os.path.join(_inst_dir, n))
                               for n in os.listdir(_inst_dir)}
            except OSError:
                _installers = {}
            return self.send_json(200, {
                'ok': True, 'app': APP, 'port': PORT,
                # 版本统一（v2.6.0）：不再硬编码——NAS 网页版本以 www/version.txt 为准，
                # pkg_version=装包 manifest 版本（飞牛应用中心展示值），两者不一致即可诊断
                'version': local_web_version(), 'pkg_version': pkg_manifest_version(),
                'req_path': self.path,
                'trim_pkgvar': os.environ.get('TRIM_PKGVAR'),
                'trim_appdest': os.environ.get('TRIM_APPDEST'),
                'appshare_dir': APPSHARE_DIR,
                'data_root': DATA_ROOT, 'data_file': DATA_FILE,
                'data_root_detail': DATA_ROOT_DETAIL,
                'data_exists': os.path.exists(DATA_FILE),
                'data_size': os.path.getsize(DATA_FILE) if os.path.exists(DATA_FILE) else 0,
                'installers_dir': os.path.join(DATA_ROOT, 'installers'),
                'installers': _installers,
                'databak_dir': DATABAK_DIR,
                'databak': _bak_list(),
                'migrate_sources': [s for s in MIGRATE_FILES if os.path.exists(s) and os.path.abspath(s) != os.path.abspath(DATA_FILE)],
                'sections': len(secs),
                'pic': pic_stats(),
                'scan': scan,
            })
        if path == '/api/ota/check':
            # 检查 GitHub Release 新版本；断网时回退最近一次缓存结果
            try:
                return self.send_json(200, ota_check())
            except OTAError as e:
                extra = {'ok': False, 'err': str(e), 'code': e.code, 'stage': 'check'}
                if e.http:
                    extra['http'] = e.http
                if e.extra:
                    extra['detail'] = e.extra
                try:
                    with open(os.path.join(OTA_DIR, 'ota_cache.json'), encoding='utf-8') as f:
                        cache = json.load(f)
                    cache['ok'] = False
                    cache['err'] = str(e)
                    cache['code'] = e.code
                    cache['stale'] = True
                    return self.send_json(200, cache)
                except Exception:
                    extra['stale'] = False
                    return self.send_json(200, extra)
            except Exception as e:
                try:
                    with open(os.path.join(OTA_DIR, 'ota_cache.json'), encoding='utf-8') as f:
                        cache = json.load(f)
                    cache['ok'] = False
                    cache['err'] = str(e)
                    cache['stale'] = True
                    return self.send_json(200, cache)
                except Exception:
                    return self.send_json(200, {'ok': False, 'err': str(e), 'code': 'unknown'})
        if path == '/api/ota/state':
            st = ota_state()
            st.setdefault('local', local_web_version())
            st['cfg'] = ota_cfg()  # 自动更新策略回显（2026-12-31 设置页配置块）
            return self.send_json(200, st)
        if path == '/api/ota/log':
            # 更新日志尾部（客户端「查看日志」展示）；path 供用户在 NAS 文件管理器定位
            log_path = os.path.join(OTA_DIR, 'ota_update.log')
            try:
                with open(log_path, encoding='utf-8') as f:
                    lines = f.read().splitlines()
            except OSError:
                lines = []
            return self.send_json(200, {'ok': True, 'lines': lines[-120:], 'path': log_path})
        if path == '/api/ota/token':
            # 远程触发授权码查看：仅同源放行——本服务 CORS 为 *，跨源页面本可读任意 GET
            # 响应，授权码绝不能漏给恶意网页；APK（Origin:null）也不放行，授权码应在 NAS
            # 网页端查看后填入 APP
            origin = (self.headers.get('Origin') or '').strip()
            host = (self.headers.get('Host') or '').strip()
            if origin and origin != 'null' \
                    and origin not in ('http://' + host, 'https://' + host):
                return self.send_json(403, {'ok': False, 'err': '授权码仅限 NAS 同源页面查看'})
            return self.send_json(200, {'ok': True, 'token': ota_token()})
        if path == '/api/apkota/check':
            # 手机 App OTA 新链（v2.6.4）：GitHub Release 最新 App 包信息；失败 404 → App 回退旧链
            try:
                return self.send_json(200, apkota_check())
            except OTAError as e:
                ota_log('apkota: check fail code=%s %s' % (e.code, e), 'WARN')
                return self.send_json(404, {'ok': False, 'err': str(e), 'code': e.code})
        if path == '/api/apkota/latest.apk':
            # 最新 APK 流式代理（App downloadApk 直吃；GitHub 直连不通时经 NAS 中转）
            try:
                apkota_stream_to(self)
            except OTAError as e:
                # 仅响应头未发出时才会到这里
                return self.send_json(502, {'ok': False, 'err': str(e), 'code': e.code})
            return None
        if path == '/api/weather':
            from urllib.parse import urlparse, parse_qs
            qs = parse_qs(urlparse(self.path).query)
            try:
                lat = float(qs.get('lat', [''])[0])
                lon = float(qs.get('lon', [''])[0])
            except (ValueError, IndexError):
                return self.send_json(400, {'ok': False, 'err': 'bad lat/lon'})
            try:
                return self.send_json(200, fetch_weather(lat, lon))
            except Exception as e:
                return self.send_json(502, {'ok': False, 'err': str(e)})
        if path == '/api/photos':
            # 照片书：列举相册目录一层（照片按名称排序、含毫秒时间戳/字节大小；子目录仅列名不递归）
            from urllib.parse import urlparse, parse_qs
            qs = parse_qs(urlparse(self.path).query)
            rel = norm_photo_rel(qs.get('dir', [''])[0])
            if rel is None:
                return self.send_json(400, {'ok': False, 'err': "路径段不可含 '..'"})
            try:
                limit = int(qs.get('limit', [''])[0])
            except ValueError:
                limit = 0
            if limit <= 0:
                limit = PHOTO_LIST_DEFAULT
            limit = min(limit, PHOTO_LIST_MAX)
            root = photos_root()
            got = list_photos(root, rel, limit)
            if got is None:
                return self.send_json(404, {'ok': False, 'err': '目录不存在或不可读'})
            dirs, photos = got
            return self.send_json(200, {'ok': True, 'root': root, 'dir': rel, 'dirs': dirs, 'photos': photos})
        if path == '/api/photo':
            # 照片书：单张照片原图/缩略图字节流；th 为最长边 1..2000，非法或缺省 → 原图
            from urllib.parse import urlparse, parse_qs
            qs = parse_qs(urlparse(self.path).query)
            rel = norm_photo_rel(qs.get('src', [''])[0])
            if not rel:
                return self.send_json(400, {'ok': False, 'err': "缺少 src 或路径段不可含 '..'"})
            try:
                th = int(qs.get('th', [''])[0])
            except ValueError:
                th = 0
            if not (1 <= th <= 2000):
                th = 0
            found = resolve_photo_path(photos_root(), rel)
            if not found or not os.path.isfile(found):
                return self.send_json(404, {'ok': False, 'err': '照片不存在'})
            try:
                with open(found, 'rb') as f:
                    data = f.read()
            except OSError as e:
                return self.send_json(404, {'ok': False, 'err': str(e)})
            ctype = mimetypes.guess_type(found)[0] or 'application/octet-stream'
            if th:
                thumb = make_photo_thumb(data, th)
                if thumb is not None:  # 无 PIL/不支持格式/失败 → 回退原图字节
                    data, ctype = thumb, 'image/jpeg'
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'public, max-age=86400')
            self.end_headers()
            self.wfile.write(data)
            return None
        if path.startswith('/api/'):
            # 未知 API 返回 JSON 而非基类 HTML 404 页：前端统一按 JSON 解析，
            # HTML 只会让 r.json() 抛 "Unexpected token '<'" 掩盖真实问题
            return self.send_json(404, {'ok': False, 'err': '未知接口 ' + path})
        return super().do_GET()

    def do_HEAD(self):
        # 照片/文件接口只读：非 GET（含 HEAD）一律 405；静态文件仍走基类
        p = self.path.split('?')[0]
        if p in ('/api/photos', '/api/photo', '/api/file') or p.startswith('/pic/'):
            return self.send_error(405)
        return super().do_HEAD()

    def do_DELETE(self):
        # 统一文件服务删除（2026-12-31，复测 C3：删除记录后 NAS 端附件残留）：
        # DELETE /api/file?path=pic/<相对路径>；仅限 pic/ 前缀（norm_photo_rel 防穿越），
        # CSRF 同源闸门与 POST 一致。客户端删除业务记录时对每个附件调用。
        path = self.path.split('?')[0]
        if path != '/api/file':
            return self.send_error(405)
        if not self._same_origin_safe():
            return self.send_json(403, {'ok': False, 'err': '跨站写请求已拒绝（Origin 校验失败）'})
        from urllib.parse import urlparse, parse_qs, unquote
        qs = parse_qs(urlparse(self.path).query)
        rel = norm_photo_rel(unquote(qs.get('path', [''])[0]))
        if not rel or not rel.startswith('pic/'):
            return self.send_json(400, {'ok': False, 'err': 'path 必须以 pic/ 开头'})
        sub = rel[len('pic/'):]  # 与 save_file 同口径剥掉 pic/ 前缀再拼 file_root()——
        # 客户端传的 relPath 含 pic/ 前缀，不剥会拼成 pic/pic/... 恒 404（2026-12-31 冒烟实测发现）
        full = resolve_photo_path(file_root(), sub)
        if not full or not os.path.isfile(full):
            return self.send_json(404, {'ok': False, 'err': '文件不存在'})
        try:
            os.remove(full)
        except OSError as e:
            return self.send_json(500, {'ok': False, 'err': str(e)})
        return self.send_json(200, {'ok': True, 'path': rel})

    def do_POST(self):
        path = self.path.split('?')[0]
        if path.startswith('/api/') and not self._same_origin_safe():
            return self.send_json(403, {'ok': False, 'err': '跨站写请求已拒绝（Origin 校验失败）'})
        if path in ('/api/photos', '/api/photo'):
            return self.send_error(405)  # 照片接口只读：仅 GET，其余方法 405
        if path == '/api/file':
            # 统一文件服务上传：?path=pic/<相对路径>，body=原始文件字节（不压缩不转码）
            from urllib.parse import urlparse, parse_qs
            qs = parse_qs(urlparse(self.path).query)
            rel = norm_photo_rel(qs.get('path', [''])[0])
            if not rel or not rel.startswith('pic/'):
                return self.send_json(400, {'ok': False, 'err': 'path 必须以 pic/ 开头'})
            data = self.read_body()
            if not data:
                return self.send_json(400, {'ok': False, 'err': 'bad body size'})
            try:
                full = save_file(rel, data)
            except Exception as e:
                return self.send_json(500, {'ok': False, 'err': str(e)})
            if not full:
                return self.send_json(400, {'ok': False, 'err': '扩展名不允许或路径非法'})
            return self.send_json(200, {'ok': True, 'path': rel, 'size': len(data)})
        if path == '/api/ota/remote':
            # APP/远端设备触发入口（req：远程触发更新，2026-12-31）：body {token, action}。
            # check=检测新版本；download=只下载+校验（state=ready）；install=走与 NAS 网页端
            # 完全相同的 apply 全链路（备份/闸门/校验/回滚全部在 NAS 本地执行，APP 只是触发
            # 入口，无法绕过任何安全策略）。忙时回 busy，APP 据此提示并禁止重复下发。
            raw = self.read_body()
            if raw is None:
                return self.send_json(400, {'ok': False, 'err': 'bad body size'})
            try:
                payload = json.loads(raw.decode('utf-8'))
            except Exception as e:
                return self.send_json(400, {'ok': False, 'err': str(e)})
            if not self._ota_write_authed(payload):
                ota_log('remote: rejected (bad token) from %s' % self.address_string(), 'WARN')
                return self.send_json(403, {'ok': False, 'err': '授权码无效或不匹配，请到 NAS 设置页核对',
                                            'code': 'need_token'})
            action = str(payload.get('action') or '')
            ota_log('remote: action=%s from %s' % (action, self.address_string()))
            if action == 'check':
                try:
                    return self.send_json(200, {'ok': True, 'result': ota_check(trigger='remote')})
                except OTAError as e:
                    return self.send_json(200, {'ok': False, 'err': str(e), 'code': e.code})
            if action == 'download':
                st = ota_apply_async(download_only=True, source='remote')
            elif action == 'install':
                st = ota_apply_async(source='remote')
            else:
                return self.send_json(400, {'ok': False, 'err': 'action 必须是 check/download/install'})
            st['ok'] = not st.get('busy')
            if st.get('busy'):
                st['code'] = 'busy'
            return self.send_json(200, st)
        if path == '/api/ota/token/reset':
            # 重新生成远程授权码：同源网页端可直接重置；携带旧授权码也放行（远端自助换绑）
            if not self._ota_write_authed(self.body_json()):
                return self.send_json(403, {'ok': False, 'err': '重新生成授权码需要同源访问或携带旧授权码',
                                            'code': 'need_token'})
            return self.send_json(200, ota_token_reset())
        if path == '/api/ota/apply':
            # 写操作鉴权闸门（2026-12-31）：同源网页端放行；无 Origin/Origin:null 须带授权码
            # （2026-12-31 冒烟修正：原实现不读 body，APP 经 otaPost 带 body.token 的
            #  远程触发会被误判 need_token）
            if not self._ota_write_authed(self.body_json()):
                return self.send_json(403, {'ok': False, 'err': '触发更新需要远程授权码（同源网页端无需）',
                                            'code': 'need_token'})
            return self.send_json(200, ota_apply_async())
        if path == '/api/ota/cancel':
            if not self._ota_write_authed(self.body_json()):
                return self.send_json(403, {'ok': False, 'err': '取消更新需要远程授权码（同源网页端无需）',
                                            'code': 'need_token'})
            # 取消进行中的更新：下载循环逐块检查取消标记；已下载部分保留供断点续传
            OTA_CANCEL.set()
            return self.send_json(200, {'ok': True, 'state': ota_state()})
        if path == '/api/ota/config':
            raw = self.read_body()
            if raw is None:
                return self.send_json(400, {'ok': False, 'err': 'bad body size'})
            try:
                payload = json.loads(raw.decode('utf-8'))
            except Exception as e:
                return self.send_json(400, {'ok': False, 'err': str(e)})
            if not self._ota_write_authed(payload):
                return self.send_json(403, {'ok': False, 'err': '保存更新策略需要远程授权码（同源网页端无需）',
                                            'code': 'need_token'})
            return self.send_json(200, ota_save_cfg(payload))
        if path == '/api/ota/restore-data':
            # 运维接口（req：数据兜底还原）：显式调用，从最近更新前快照还原 data.json
            return self.send_json(200, ota_restore_data())
        if path == '/api/migrate':
            return self.send_json(200, do_migrate())
        if path != '/api/data':
            return self.send_json(404, {'ok': False, 'err': '未知接口 ' + path})
        raw = self.read_body()
        if raw is None:
            return self.send_json(400, {'ok': False, 'err': 'bad body size'})
        try:
            payload = json.loads(raw.decode('utf-8'))
            sections = payload.get('sections')
            if not isinstance(sections, dict):
                raise ValueError('sections must be an object')
            clean = {}
            for name, s in sections.items():
                # 分区名格式白名单（历史分区 ex_items_v1 无点也合法；防任意键注入垃圾分区）
                if not re.match(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', str(name)):
                    raise ValueError('非法分区名: %s' % str(name)[:40])
                if isinstance(s, dict) and 'data' in s:
                    clean[str(name)] = {'ver': s.get('ver'), 'data': s.get('data')}
            if not clean:
                raise ValueError('no valid section')
        except Exception as e:
            return self.send_json(400, {'ok': False, 'err': str(e)})
        if _DATA_CORRUPT:
            return self.send_json(503, {
                'ok': False,
                'err': '数据文件损坏已隔离（见 data.json.corrupt-*），已拒绝写入以防覆盖丢失；'
                       '请从 .corrupt 文件或 data/bak/ 快照恢复 data.json 后重启服务，'
                       '或调用 POST /api/ota/restore-data 还原更新前快照'})
        now = int(time.time() * 1000)
        with LOCK:
            state = load_state()
            bak = snapshot_before_import(state)  # 覆盖前自动留底
            seqs = {}
            for name, s in clean.items():
                prev = state['sections'].get(name, {})
                seq = int(prev.get('seq') or 0) + 1  # 服务器分配单调递增序号
                state['sections'][name] = {
                    'seq': seq,
                    'ts': now,
                    'ver': str(s.get('ver') or prev.get('ver') or ''),
                    'data': s.get('data')
                }
                seqs[name] = seq
            save_state(state)
        return self.send_json(200, {'ok': True, 'seqs': seqs, 'bak': bak})


if __name__ == '__main__':
    if '--selfcheck' in sys.argv:
        # OTA 服务端自热更前的试运行探针：只执行模块级代码（导入+目录探测），
        # 不绑端口不迁移数据；退出码 0 = 新 server.py 可以上线
        print('selfcheck ok', flush=True)
        sys.exit(0)
    reorganize_data_dirs()  # v2.1.9 目录规范化：旧散落文件归位 data/ ota/ logs/（幂等）
    migrate_legacy_data()
    migrate_legacy_baks()  # 旧散落数据快照归位 data/bak/（幂等）
    seed_ota_cfg()
    ota_recover_www()  # 断电兜底：www 缺失时从 www_bak 回滚
    _ota_verify_on_boot()  # 安装后自检（req：上轮更新留下 pendingVerify 时执行一次）
    threading.Thread(target=_ota_auto_loop, daemon=True).start()  # 定时检查/自动安装（默认全关）
    _copied, _removed = sync_installers()
    if _copied or _removed:
        print('installers synced: +%s -%s' % (', '.join(_copied) or '-', ', '.join(_removed) or '-'),
              flush=True)
    httpd = ThreadingHTTPServer(('0.0.0.0', PORT), Handler)
    print('serving %s on port %d, data file: %s' % (WWWDIR, PORT, DATA_FILE), flush=True)
    httpd.serve_forever()
