# 方案：版本统一 + 更新自检日志 + What's new 区间弹窗（v2.6.0）

> 排查结论先行，改动范围与风险见文末。版本规划：fpk manifest **2.6.0** / APK versionName **2.6.0**(vC48)。
> ⚠️ 关键决策：按需求「三者统一」，APK versionName 从 2.1.x 双轨**统一切到 2.6.0**（versionCode 继续递增 48）——否则 whatsnewList 段落键（fpk 版本）与 APK 比较键（2.1.x）错轨，区间过滤永远匹配不上。已装手机 versionCode 47→48 正常触发升级；区间 (2.1.19 → 2.6.0] 会按序展示 v2.1.34~v2.6.0 全部段落，符合「跨多版本依次展示」需求。

## 一、版本不一致（版本管理页 2.4.0 vs 应用展示 2.1.16）

### 1. 版本展示共 4 处来源（排查结论）
| 展示处 | 来源 | 现状 |
|---|---|---|
| 飞牛「版本管理」页 | fpk/manifest version（fnOS 读装包清单） | 2.4.0 ✓（装包即清单版本） |
| 设置页「当前版本」 | NAS `www/version.txt`（构建产物） | **2.1.16 ✗ 滞后戳** |
| 主页底部徽标 | [host.js](../js/host.js) `XJ.VERSION` 硬编码 | **'2.1.0' ✗ 从未随发版更新** |
| `/api/debug` version | [server.py](../fpk/app/server.py) 硬编码 | **'2.4.0' ✗** |

### 2. 根因链（为什么 NAS 上 version.txt 停在 2.1.16）
1. `fpk/app/www/` 是 gitignore 的**构建产物**；build-fpk.ps1 自 v2.1.2b(7ad86bd) 起打包时把 manifest 版本写入 www/version.txt。
2. [make-release.py](../../.tools/make-release.py) 打 web-dist.zip 时**只有磁盘上没有 version.txt 才写 --ver**，有就直接打包磁盘残留文件。v2.4.0 发布会话未重跑 build-fpk → 磁盘残留 2.1.16 时期产物 → **web-dist.zip 版面代码是新的、版本戳是旧的**。
3. NAS 端 OTA 整目录换 www → 页面代码变新、`version.txt` 停在 2.1.16 → 设置页显示 2.1.16；OTA 比对 local=2.1.16（或更早 2.2.0）< remote → **持续提示更新**，即「当前已是 2.4.0，提示从 2.2.0 升级」的跳变来源。
4. host.js `XJ.VERSION`、server.py debug version 两处硬编码从未跟随发版。

### 3. 手机 App 远程更新链路复测（结论：链路正确，仅弹窗数据需改）
- MainActivity.checkUpdate 读 NAS `/version.json`（versionCode/versionName/apkUrl），`code > pi.versionCode` 才提示；version.json 由 build-fpk.ps1 从 AndroidManifest 自动注入 ✓ 三者一致，比对逻辑无需改。

## 二、更新自检提示 & 日志
- 「从 2.2.0 升级」根因 = local 戳滞后（同上），修掉戳源即消失；`ver_tuple` 已是语义化比较（数值逐段 + 预发布 -1 段），保留不动。
- `ota_check()` 增加 `trigger` 参数（manual/auto/remote）；日志补齐需求字段：
  `check: start local=… repo=… trigger=…`；`check: done local=… remote=… update=yes|no url=拉取包地址 size=… trigger=…`（时间戳由 ota_log 前缀自带）。

## 三、What's new 区间弹窗
**数据结构（单一数据源 fpk/whatsnew.txt，`vX.Y.Z` 标题 + `· ` 条目）→ 解析为 sections `[{v,t}]`：**
- build-fpk.ps1：`www/version.json` 增 **whatsnewList**（全列表）；legacy `whatsnew` 从「整文件原文」改为「当前版本 section」（旧 APK 也只见当前版说明，兼容）。
- make-release.py：GitHub `version.json` 同样增 whatsnewList；`notes` 从「整文件」改为「当前版本 section」（设置页提示不再滚出历史）。
- 旧 version.json（无 whatsnewList）→ APK 回退 legacy whatsnew/默认文案，向后兼容。

**APK（MainActivity.java）：**
- 新增 `verCmp()` 语义化版本比较；更新可用弹窗按区间 **(cur → target]** 过滤、升序展示。
- 新增「更新完成 What's new」：onCreate 记录 prefs `lastVerCode/lastVerName`；版本变化后首次打开弹区间 (lastVer → 当前] 内容；**全新安装（无 lastVer）弹当前版本 section 说明**；数据来自 NAS version.json，离线静默、下次再试。

**NAS 网页（home.js + index.html）：**
- otaPoll `done` 时 sessionStorage 记 `{from: verify.from, to: version}` → reload 后读出、fetch('version.json') 区间过滤 → 新增「本次更新内容 vX → vY」浮层；区间空/无数据不弹。

## 四、改动清单
| 文件 | 改动 |
|---|---|
| .tools/make-release.py | ①恒写 www/version.txt=args.ver（磁盘文件不进包）②--ver ≠ manifest → 报错退出 ③notes=当前版 section ④version.json + whatsnewList |
| .tools/publish-release.ps1 | 发布前三重校验：manifest==Ver、www/version.txt==Ver、index.html 存在，不满足红字报错并提示先跑 build-fpk.ps1 |
| fpk/app/server.py | /api/debug version→local_web_version()；+pkg_manifest 诊断字段（读装包 manifest version）；ota_check trigger 参数+日志增强；auto/remote 调用点传 trigger |
| js/host.js | XJ.VERSION → 2.6.0（APK 兜底徽标） |
| js/home.js | 主页徽标 NAS 网页时 fetch version.txt 覆盖；done 后 sessionStorage+区间浮层逻辑 |
| index.html | What's new 浮层 DOM（复用 alm-sheet 风格） |
| android/…/MainActivity.java | verCmp + 更新弹窗区间过滤 + 更新完成 What's new（含全新安装分支） |
| build-fpk.ps1 | www/version.json + whatsnewList、legacy whatsnew=当前版 section；host.js 版本漂移黄色警告 |
| fpk/manifest / fpk/whatsnew.txt / fpk/release-notes.txt | 版本号 2.6.0 + 新版段 |
| android/AndroidManifest.xml | versionName 2.1.20 / versionCode 48 |

## 五、风险
1. make-release 恒写 version.txt + manifest 校验 = 发布比旧版更严格（错配直接失败，防再发错版）——按推荐方案执行。
2. version.json notes / legacy whatsnew 从全历史改为当前版 section：展示内容变短，正是需求目标；旧 APK/旧 server 对新字段**忽略未知键**，完全兼容。
3. JSON 结构仅新增 `whatsnewList` 字段，不破坏历史数据；whatsnew.txt 数据源不动，逐版本段落天然兼容旧格式。

## 六、自测
make-release 产物断言（version.txt 恒戳 / manifest 错配报错 / notes 单版 section / whatsnewList 解析与区间过滤 JS 镜像测试）+ py_compile + 全部改动 JS node --check + MainActivity 逻辑走查 → 提交 GitHub → Release v2.6.0。
