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
# 安装包归档（只保留最新，便于整目录备份）：
#   启动时 + 每次 GET /version.json（手机热更新检查）时，把 www/apk 下的 *.apk/*.fpk
#   同步复制到 <数据目录>/installers/（同名同字节数则跳过），并删除归档目录里
#   不在当前包内的旧版本文件——历史安装包不在 NAS 沉淀，备份目录始终只有最新包。
import io
import json
import mimetypes
import os
import shutil
import sys
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

APPDEST = os.environ.get('TRIM_APPDEST', '/var/apps/mini-family')
# ⚠️ 实测飞牛注入的 TRIM_APPDEST 是安装根（如 /vol1/@appcenter/mini-family），不带 target 层
PKGVAR = os.environ.get('TRIM_PKGVAR', '/var/apps/mini-family/var')
WWWDIR = os.environ.get('TRIM_WWW') or os.path.join(APPDEST, 'www')
PORT = int(os.environ.get('TRIM_SERVICE_PORT') or (sys.argv[1] if len(sys.argv) > 1 else 8090))
MAX_BODY = 64 * 1024 * 1024  # 请求体上限 64MB（小家族含照片 dataURL，整包同步体积较大）
APP = 'mini-family'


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
for _name, _dir in DATA_CANDIDATES:
    _ok = _ensure_dir(_dir)
    DATA_ROOT_DETAIL.append({'name': _name, 'path': _dir, 'writable': _ok})
    if _ok and DATA_ROOT is None:
        DATA_ROOT = _dir
if DATA_ROOT is None:
    DATA_ROOT = '/tmp/mini-family-data'
    _ensure_dir(DATA_ROOT)
    DATA_ROOT_DETAIL.append({'name': 'tmp', 'path': DATA_ROOT, 'writable': True})
DATA_FILE = os.path.join(DATA_ROOT, 'data.json')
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


def load_state():
    try:
        with open(DATA_FILE, 'r', encoding='utf-8') as f:
            state = normalize(json.load(f))
        if state:
            return state
    except Exception:
        pass
    return {'app': APP, 'sections': {}}


def save_state(state):
    os.makedirs(DATA_ROOT, exist_ok=True)
    tmp = DATA_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(state, f, ensure_ascii=False)
    os.replace(tmp, DATA_FILE)  # 原子替换，避免写一半被读到


SNAPSHOT_KEEP = 5  # 导入快照保留份数


def snapshot_before_import(state):
    """写入分区前快照当前数据 → var/data.json.bak-<时间>，保留最近 SNAPSHOT_KEEP 份。
    任何分区写入（含设备端同步推送）都会先留底，误导入可从这里整包恢复。"""
    try:
        if not (state.get('sections') or {}):
            return None
        name = 'data.json.bak-' + time.strftime('%Y%m%d-%H%M%S')
        path = os.path.join(DATA_ROOT, name)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(state, f, ensure_ascii=False)
        baks = sorted(f for f in os.listdir(DATA_ROOT) if f.startswith('data.json.bak-'))
        for old in baks[:-SNAPSHOT_KEEP]:
            try:
                os.remove(os.path.join(DATA_ROOT, old))
            except OSError:
                pass
        return name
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
    with LOCK:
        state = load_state()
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
        # /api/photo 字节流走浏览器长缓存（在 do_GET 里单独发 public, max-age=86400），
        # 其余响应仍 no-cache，保证设置与数据接口即时生效
        if getattr(self, 'path', '').split('?')[0] != '/api/photo':
            self.send_header('Cache-Control', 'no-cache')
        # CORS：允许 APK（file:// 来源 origin=null）与局域网内跨源页面访问
        self.send_header('Access-Control-Allow-Origin', '*')
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write('%s - %s\n' % (self.address_string(), fmt % args))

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

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/version.json':
            sync_installers()  # 手机热更新检查时顺带归档 www/apk 安装包（失败不影响响应）
        if path == '/api/data':
            with LOCK:
                state = load_state()
            return self.send_json(200, state)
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
                'version': '1.3.1', 'req_path': self.path,
                'trim_pkgvar': os.environ.get('TRIM_PKGVAR'),
                'trim_appdest': os.environ.get('TRIM_APPDEST'),
                'appshare_dir': APPSHARE_DIR,
                'data_root': DATA_ROOT, 'data_file': DATA_FILE,
                'data_root_detail': DATA_ROOT_DETAIL,
                'data_exists': os.path.exists(DATA_FILE),
                'data_size': os.path.getsize(DATA_FILE) if os.path.exists(DATA_FILE) else 0,
                'installers_dir': os.path.join(DATA_ROOT, 'installers'),
                'installers': _installers,
                'migrate_sources': [s for s in MIGRATE_FILES if os.path.exists(s) and os.path.abspath(s) != os.path.abspath(DATA_FILE)],
                'sections': len(secs),
                'scan': scan,
            })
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
        return super().do_GET()

    def do_HEAD(self):
        # 照片接口只读：非 GET（含 HEAD）一律 405；静态文件仍走基类
        if self.path.split('?')[0] in ('/api/photos', '/api/photo'):
            return self.send_error(405)
        return super().do_HEAD()

    def do_POST(self):
        path = self.path.split('?')[0]
        if path in ('/api/photos', '/api/photo'):
            return self.send_error(405)  # 照片接口只读：仅 GET，其余方法 405
        if path == '/api/migrate':
            return self.send_json(200, do_migrate())
        if path != '/api/data':
            self.send_error(404)
            return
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
                if isinstance(s, dict) and 'data' in s:
                    clean[str(name)] = {'ver': s.get('ver'), 'data': s.get('data')}
            if not clean:
                raise ValueError('no valid section')
        except Exception as e:
            return self.send_json(400, {'ok': False, 'err': str(e)})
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
    migrate_legacy_data()
    _copied, _removed = sync_installers()
    if _copied or _removed:
        print('installers synced: +%s -%s' % (', '.join(_copied) or '-', ', '.join(_removed) or '-'),
              flush=True)
    httpd = ThreadingHTTPServer(('0.0.0.0', PORT), Handler)
    print('serving %s on port %d, data file: %s' % (WWWDIR, PORT, DATA_FILE), flush=True)
    httpd.serve_forever()
