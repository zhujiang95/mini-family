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
import json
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


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WWWDIR, **kwargs)

    def end_headers(self):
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
            return self.send_json(200, {
                'ok': True, 'app': APP, 'port': PORT,
                'version': '1.2.0', 'req_path': self.path,
                'trim_pkgvar': os.environ.get('TRIM_PKGVAR'),
                'trim_appdest': os.environ.get('TRIM_APPDEST'),
                'appshare_dir': APPSHARE_DIR,
                'data_root': DATA_ROOT, 'data_file': DATA_FILE,
                'data_root_detail': DATA_ROOT_DETAIL,
                'data_exists': os.path.exists(DATA_FILE),
                'data_size': os.path.getsize(DATA_FILE) if os.path.exists(DATA_FILE) else 0,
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
        return super().do_GET()

    def do_POST(self):
        path = self.path.split('?')[0]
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
        return self.send_json(200, {'ok': True, 'seqs': seqs})


if __name__ == '__main__':
    migrate_legacy_data()
    httpd = ThreadingHTTPServer(('0.0.0.0', PORT), Handler)
    print('serving %s on port %d, data file: %s' % (WWWDIR, PORT, DATA_FILE), flush=True)
    httpd.serve_forever()
