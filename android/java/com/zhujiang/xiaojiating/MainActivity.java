package com.zhujiang.xiaojiating;

import android.app.Activity;
import android.app.AlarmManager;
import android.app.AlertDialog;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.ContentProviderOperation;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.ContactsContract;
import android.provider.Settings;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;

/**
 * WebView 壳：加载 assets/www 下的小家庭整合应用（主页 + 模块）。
 * 主页与各模块页同在 file:///android_asset 域内，localStorage 天然共享，
 * 统一配置（NAS 地址/城市）在主页设置一次即可。
 *
 * 热更新：fpk 打包时把最新 APK 与 version.json 一起发布到 NAS，本应用启动后
 * 原生拉取 {NAS}/version.json 比对 versionCode，有新版则弹窗提示，确认后
 * 下载 APK 到应用私有目录并调起系统安装器（无需重新安装整套应用之外的任何工具）。
 */
public class MainActivity extends Activity {

    /** 出厂默认数据中心地址（与 js/host.js DEFAULT_SERVER 保持一致）：
     *  空 = 本地模式（2027-01-01 需求①）——OTA 版本检查仅在用户配置数据中心后进行 */
    private static final String DEFAULT_SERVER = "";

    private WebView webView;
    private boolean updateChecked = false; // 每次进程启动只检查一次
    private boolean pageReady = false;     // 首个页面加载完成（wt=refresh 静默刷新的前置条件）
    private String pendingInstall = null;  // 已下载待安装的 APK；授权「安装未知应用」后回来自动续装

    /** 存活实例引用（onCreate 登记/onDestroy 注销）：组件⟳广播同进程直调 evaluateJavascript 用 */
    private static MainActivity instance = null;

    /**
     * 组件⟳局部刷新的页面侧数据更新（2026-12-31）：WebView 存活且页面就绪时，
     * 复用页面既有 XJSync.poll()（远端对账落地 localStorage）+ XJWidget.pushNow()（立即重建快照，
     * 不走 200ms 防抖——刷新广播返回/进程休眠时防抖定时器可能丢；经 saveWidgetData → saveData 自动重绘组件）。
     * 进程不在/页面未就绪 → 静默跳过，数据新鲜度由「打开 APP / 系统 30 分钟定时 / 数据变更推送」既有通道兜底。
     * 只在 UI 线程注入这两行 JS，不 loadUrl 不 reload，正在输入的内容不受影响。
     */
    public static void postJsSync() {
        MainActivity act = instance;
        if (act == null || act.webView == null || !act.pageReady) return;
        act.runOnUiThread(() -> {
            if (act.webView == null || !act.pageReady) return; // 窗口期销毁兜底
            act.webView.evaluateJavascript(
                    "window.XJSync && XJSync.poll();window.XJWidget && (XJWidget.pushNow ? XJWidget.pushNow() : XJWidget.push())", null);
        });
    }

    /** 相册/文件选择请求码（WebChromeClient.onShowFileChooser 的配套 onActivityResult） */
    private static final int FILE_CHOOSER_REQUEST = 1101;

    /** 进行中的文件选择回调：onShowFileChooser 登记，onActivityResult 消费后置 null */
    private ValueCallback<Uri[]> fileUploadCallback;

    /**
     * 系统深浅色切换监听（req9.1）：ACTION_CONFIGURATION_CHANGED 只能运行时注册（manifest 静态注册收不到），
     * 收到后全量刷新全部小组件，组件即时跟随系统深浅色换背景/文字。
     * 进程不在运行时收不到广播，组件保持旧配色，等下次打开应用（任何一次 refreshAllWidgets 触发）时按新主题重绘。
     */
    private final BroadcastReceiver themeReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!Intent.ACTION_CONFIGURATION_CHANGED.equals(intent.getAction())) return;
            refreshAllWidgets();   // 小组件按新主题重绘（req9.1 既有逻辑）
            notifyJsSystemTheme(); // WebView 页面同步切主题（2027-01-01 需求④）
        }
    };

    /** 系统深浅色变化 → 通知当前页面重算主题（2027-01-01 暗夜跟随系统修复）。
     *  Android WebView 内核对 prefers-color-scheme 支持不完整/不实时（旧内核与
     *  国产 ROM 常见），theme.js 的 matchMedia 监听收不到系统切换——由原生广播桥接：
     *  页面侧 XJTheme.onSystemTheme() 在 auto 模式下经 AndroidBridge.systemDark()
     *  拿真实系统状态后重算 data-theme；手动 light/dark 不受影响。 */
    private void notifyJsSystemTheme() {
        MainActivity act = instance;
        if (act == null || act.webView == null || !act.pageReady) return;
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView == null || !pageReady) return; // 窗口期销毁兜底
                webView.evaluateJavascript(
                        "window.XJTheme && XJTheme.onSystemTheme && XJTheme.onSystemTheme()", null);
            }
        });
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        instance = this; // 组件⟳广播直调钩子（postJsSync）
        webView = new WebView(this);
        setContentView(webView);

        // 提醒闹钟重排（2026-12-31）：覆盖安装升级后 AlarmManager 已注册闹钟被系统清空，
        // 但 files/reminders.json 持久化清单仍在——启动即按清单重排，无需等 JS 页面加载。
        // BootReceiver 负责开机场景，这里补齐「升级安装 / 进程被杀后重启」场景。
        ReminderHelper.rescheduleAll(this);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // localStorage 必须开启，否则数据无法保存
        webView.addJavascriptInterface(new NativeBridge(), "AndroidBridge");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                if (updateChecked) return;
                updateChecked = true;
                // 应用打开即刷新小组件日期（XJWidget 由主页 JS 提供，未就绪时短路跳过）
                view.evaluateJavascript("window.XJWidget && XJWidget.push()", null);
                // 读用户配置的 NAS 地址（evaluateJavascript 返回 JSON 字面量，见 resolveServer）
                view.evaluateJavascript("localStorage.getItem('xj_server')",
                        v -> {
                            String base = resolveServer(v);
                            checkUpdate(base, false);    // 有新版弹提示（区间过滤更新内容）
                            showWhatsnewIfUpdated(base); // 升级安装后一次性弹「本次更新内容」
                        });
            }
        });
        // 深链路由：小组件点击带 open/arg extra → 直接打开对应模块页，否则维持主页
        routeIntent(getIntent());

        // 关键：Android 5.0+ 的 WebView 中 <input type=file> 必须由实现了 onShowFileChooser
        // 的 WebChromeClient 接管，否则模块内「拍照/从相册选择」点击无任何反应（族谱头像/
        // 家当照片/健康报告同此根因）。
        webView.setWebChromeClient(new FileChooserChromeClient());

        // 注册系统深浅色监听：RECEIVER_NOT_EXPORTED 需 API 33+（低版本两参重载即可，系统广播不受导出限制）
        IntentFilter themeFilter = new IntentFilter(Intent.ACTION_CONFIGURATION_CHANGED);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(themeReceiver, themeFilter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(themeReceiver, themeFilter);
        }
    }

    /** 全量刷新桌面全部小组件（与 saveWidgetData 的清单保持一致；个别失败不影响其余） */
    private void refreshAllWidgets() {
        Class<?>[] widgets = widgetClasses();
        for (Class<?> w : widgets) {
            try {
                w.getMethod("pushUpdate", Context.class).invoke(null, this);
            } catch (Exception e) {
                // 单个组件刷新失败（无实例/反射异常）时跳过，其余组件继续刷新
            }
        }
    }

    /** 全部小组件 receiver 清单（saveWidgetData 与深浅色刷新共用；2.1.3 起仅四象限组件） */
    private static Class<?>[] widgetClasses() {
        return new Class<?>[]{XjtQuad4WidgetProvider.class};
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (instance == this) instance = null; // 与 onCreate 登记配对，避免悬挂引用
        unregisterReceiver(themeReceiver); // 与 onCreate 的注册配对，避免 Activity 重建后泄漏
        if (webView != null) webView.destroy(); // 干净销毁：Chromium 冲刷 DOM storage 未落盘批次
    }

    /** 通知权限申请结果（2026-12-31）：仅记录可排查日志，不重复弹窗；拒绝后由提醒设置页给「去开启」入口 */
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == 3003) {
            boolean ok = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            Log.i("Reminder", "通知权限申请结果: " + (ok ? "已授权" : "被拒绝（提醒设置页提供开启入口）"));
        }
    }

    /**
     * 桌面小组件深链路由：extra open=模块目录名（memo-todo 等）、arg=查询串（无 ?）。
     * 有 open → 加载模块页（如 file:///android_asset/www/modules/memo-todo/index.html?tab=quad）；
     * 无 open（桌面图标正常启动）→ 维持现状加载主页 index.html。
     */
    private void routeIntent(Intent intent) {
        String open = intent == null ? null : intent.getStringExtra("open");
        if (open == null || open.isEmpty()) {
            webView.loadUrl("file:///android_asset/www/index.html");
            return;
        }
        String arg = intent.getStringExtra("arg");
        // 小组件「⟳」静默刷新：页面已就绪时不重载 WebView，直接重绘全部组件——
        // 避免打断模块页里正在输入的内容（需求七.7）；冷启动时仍走正常加载，由 JS 桥推送重建数据。
        if ("wt=refresh".equals(arg) && pageReady) {
            refreshAllWidgets();
            return;
        }
        webView.loadUrl("file:///android_asset/www/modules/" + open + "/index.html"
                + (arg == null || arg.isEmpty() ? "" : "?" + arg));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent); // singleTask 复用实例，同步 getIntent 供后续读取
        routeIntent(intent); // 小组件点击复用已打开实例，路由到目标模块页
    }

    /**
     * 相册/文件选择：把模块 JS 侧 input[type=file].click() 转发到系统选择器
     * （ACTION_GET_CONTENT，仅图片），结果经 onActivityResult 回传给 WebView。
     * 不实现 onShowFileChooser 时旧版 WebView 直接吞掉点击，这正是模块内
     * 「从相册选择」无反应的根因。
     */
    private class FileChooserChromeClient extends WebChromeClient {

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                         FileChooserParams params) {
            // 上一次选择未结束又来新请求：先释放旧回调（必须回传一次，否则 WebView 拒绝后续弹窗）
            if (fileUploadCallback != null) {
                fileUploadCallback.onReceiveValue(null);
                fileUploadCallback = null;
            }
            fileUploadCallback = callback;
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("image/*"); // 模块内均为头像/照片场景
            if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true); // 家当/生活相册支持多选
            }
            try {
                startActivityForResult(Intent.createChooser(intent, "选择图片"), FILE_CHOOSER_REQUEST);
            } catch (Exception e) {
                // 设备无可用相册/文件应用：立即回传 null，让页面恢复可再次唤起
                fileUploadCallback = null;
                callback.onReceiveValue(null);
                return false;
            }
            return true;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST && fileUploadCallback != null) {
            ValueCallback<Uri[]> cb = fileUploadCallback;
            fileUploadCallback = null;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null) { // 多选
                    int n = clip.getItemCount();
                    results = new Uri[n];
                    for (int i = 0; i < n; i++) results[i] = clip.getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            cb.onReceiveValue(results);
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        // 模块页（modules/...）按物理返回键回到主页；主页再按则退出
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    /**
     * 解析 evaluateJavascript 的返回值：
     * "null" = 从未配置过 → 用出厂默认（2027-01-01 起出厂默认为空 = 本地模式不检查更新）；
     * "" = 显式清空（本地模式）→ 返回 null 不检查更新。
     */
    private String resolveServer(String raw) {
        if (raw == null) return DEFAULT_SERVER;
        String s = raw.trim();
        if ("null".equals(s)) return DEFAULT_SERVER;
        if (s.length() >= 2 && s.startsWith("\"") && s.endsWith("\"")) {
            s = s.substring(1, s.length() - 1);
        }
        s = s.trim().replaceAll("/+$", "");
        return s.isEmpty() ? null : s;
    }

    /**
     * 后台拉取版本信息，比对版本号；有新版且未被用户跳过则弹窗询问（manual=手动检测：
     * 忽略「下次再说」跳过值，无新版/失败要 toast 反馈结果）。
     * v2.6.4 双链隔离：优先 NAS 代理新链 /api/apkota/check（server.py 转发 GitHub Release
     * 的 app-version.json 与 latest.apk——旧链 version.json 由 build-fpk 从 NAS 内嵌 APK
     * 生成，版本 lockstep 于已装 fpk，永远拿不到更新的包，本需求根因）；新链不可达
     * （老版 server.py 无该端点/网络失败）自动回退旧链，原行为不变。
     * 飞牛 fpk 的 Web OTA（/api/ota/*）与本链完全独立，不受影响。
     */
    private void checkUpdate(final String base, final boolean manual) {
        if (base == null || base.isEmpty()) return;
        new Thread(() -> {
            try {
                JSONObject j = null;
                try { // 新链：NAS 代理 GitHub Release 最新包（apkUrl 已被服务端改写为 /api/apkota/latest.apk）
                    JSONObject n = new JSONObject(httpGet(base + "/api/apkota/check"));
                    if (n.optInt("versionCode", 0) > 0
                            && !n.optString("apkUrl", "").isEmpty()
                            && !n.optString("versionName", "").isEmpty()) j = n;
                } catch (Exception ignore) { /* 新链不可用 → 回退旧链 */ }
                if (j == null) j = new JSONObject(httpGet(base + "/version.json"));
                int code = j.optInt("versionCode", 0);
                String name = j.optString("versionName", "");
                String apkUrl = j.optString("apkUrl", "");
                String whatsnew = j.optString("whatsnew", "").trim();
                if (code <= 0 || apkUrl.isEmpty() || name.isEmpty()) return;
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (code <= pi.versionCode) {
                    if (manual) {
                        final String cur = pi.versionName;
                        runOnUiThread(() -> toast("已是最新版本 v" + cur));
                    }
                    return;
                }
                if (!manual && code <= getSharedPreferences("ota", MODE_PRIVATE).getInt("skip", 0)) return; // 用户跳过过
                final String cur = pi.versionName;
                // 下载 URL：新链 apkUrl 为绝对路径 /api/apkota/latest.apk（NAS 代理），
                // 旧链为 apk/xxx 相对路径（NAS www 内嵌包）——两种都锚定同一 base
                final String dl = apkUrl.startsWith("/") ? base + apkUrl : base + "/" + apkUrl;
                final JSONObject jj = j; // j 在 try 内被重赋值，非 effectively final：lambda 捕获副本
                runOnUiThread(() -> {
                    AlertDialog.Builder b = new AlertDialog.Builder(MainActivity.this)
                            .setTitle("发现新版本 " + name)
                            .setPositiveButton("立即更新", (d, w) -> downloadApk(dl, code))
                            .setNegativeButton("下次再说", (d, w) ->
                                    getSharedPreferences("ota", MODE_PRIVATE)
                                            .edit().putInt("skip", code).apply());
                    // 区间过滤（2027-01-01 v2.6.0）：whatsnewList 按版本分段，只展示
                    // (cur → target] 区间内的更新内容（跨多版本按序全部展示）；
                    // 旧清单无 whatsnewList 时回退 legacy whatsnew 全文
                    ArrayList<String[]> items = whatsnewInterval(parseWhatsnewList(jj), cur, name);
                    String body;
                    if (!items.isEmpty()) {
                        StringBuilder sb = new StringBuilder("当前 v").append(cur)
                                .append(" → 新版 v").append(name).append("\n\n");
                        for (String[] it : items) sb.append("v").append(it[0]).append("\n").append(it[1]).append("\n\n");
                        body = sb.toString().trim();
                    } else if (whatsnew.isEmpty()) {
                        body = "当前版本 v" + cur + "，更新包将从家庭 NAS 直接下载。\n现在更新吗？";
                    } else {
                        body = "当前 v" + cur + " → 新版 v" + name + "\n\n" + whatsnew;
                    }
                    int dp = (int) (getResources().getDisplayMetrics().density + 0.5f);
                    TextView tv = new TextView(MainActivity.this);
                    tv.setText(body);
                    tv.setTextSize(14);
                    tv.setLineSpacing(0, 1.25f);
                    tv.setPadding(6 * dp, 2 * dp, 6 * dp, 1 * dp);
                    ScrollView sv = new ScrollView(MainActivity.this);
                    sv.addView(tv);
                    b.setView(sv);
                    b.show();
                });
            } catch (Exception e) {
                if (manual) {
                    runOnUiThread(() -> toast("检测更新失败：" + e.getMessage()));
                }
                // 自动检测静默：无网络 / NAS 未就绪 / 无新版，不打扰正常使用
            }
        }).start();
    }

    /**
     * APP 自动更新检测恢复（2027-01-01 需求三，JS 侧 sync.js online() 调用）：
     * v2.5.0 出厂默认改本地模式后，onPageFinished 只在首个页面加载完成时读一次
     * xj_server 并消费 updateChecked——启动时未配置/未连上数据中心的用户，本进程
     * 再也不会自动检测。现在数据中心连接建立（xjsynconline）时由页面侧调本桥补一次。
     * 幂等：与 onPageFinished 启动检测共用 updateChecked 闸门，每进程只检测一次，
     * 谁先到谁执行。静默语义：无新版不弹窗不打扰；有新版弹「发现新版本」（沿用
     * checkUpdate 的版本比对/skip 跳过/区间更新内容统一规则）；本地模式（base 空）不检测。
     * @JavascriptInterface 方法运行在 WebView 后台线程：checkUpdate/showWhatsnewIfUpdated
     * 均自起线程并内部切 UI 线程弹窗，这里只做闸门判断即可安全调用。
     */
    @JavascriptInterface
    public void appCheckUpdate(final String base) {
        final MainActivity act = instance;
        if (act == null) return;
        final String b = base == null ? null : base.trim().replaceAll("/+$", "");
        if (b == null || b.isEmpty()) return; // 本地模式不检测
        act.runOnUiThread(() -> {
            if (updateChecked) return; // 本进程已自动检测过（onPageFinished 或本桥先到）
            updateChecked = true;
            act.checkUpdate(b, false);           // 静默检测：无新版不弹窗，有新版弹提示
            act.showWhatsnewIfUpdated(b); // 升级安装后一次性弹「本次更新内容」（规则不变）
        });
    }

    /**
     * 手动检测 App 更新（2027-01-02 v2.6.4，主页「版本更新」设置页按钮调用）：
     * 不受每进程一次闸门与「下次再说」跳过限制——用户主动点检测必须给结果；
     * 无新版 toast「已是最新版本」，有新版走 checkUpdate 同款弹窗，失败 toast 原因。
     * NAS 网页端无桥（AndroidBridge 缺失）由 JS 侧提示，不走到这里。
     */
    @JavascriptInterface
    public void appCheckUpdateManual(final String base) {
        final MainActivity act = instance;
        if (act == null) return;
        final String b = base == null ? null : base.trim().replaceAll("/+$", "");
        if (b == null || b.isEmpty()) {
            act.runOnUiThread(() -> toast("本地模式不检测更新，请先配置数据中心"));
            return;
        }
        act.checkUpdate(b, true);
    }

    // ===== 版本统一 & What's new 区间弹窗（2027-01-01 v2.6.0）=====

    /** 语义化版本比较：剥离 'v' 前缀后逐段数值比较，缺段补 0；带预发布后缀（-rc1 等）
     *  视为低于对应正式版（与 server.py ver_tuple 同规则）；任一段非纯数字时整体回退
     *  字符串比较。返回 -1/0/1 */
    private static int verCmp(String a, String b) {
        String sa = a == null ? "" : a.trim().replaceAll("^[vV]", "");
        String sb = b == null ? "" : b.trim().replaceAll("^[vV]", "");
        int da = sa.indexOf('-'), db = sb.indexOf('-');
        int prea = da >= 0 ? -1 : 0, preb = db >= 0 ? -1 : 0; // 预发布低于正式
        String[] xa = (da >= 0 ? sa.substring(0, da) : sa).split("\\.");
        String[] xb = (db >= 0 ? sb.substring(0, db) : sb).split("\\.");
        try {
            int n = Math.max(xa.length, xb.length);
            for (int i = 0; i < n; i++) {
                int x = i < xa.length ? Integer.parseInt(xa[i].trim()) : 0;
                int y = i < xb.length ? Integer.parseInt(xb[i].trim()) : 0;
                if (x != y) return x < y ? -1 : 1;
            }
            if (prea != preb) return prea < preb ? -1 : 1;
            return 0;
        } catch (NumberFormatException e) {
            int c = sa.compareTo(sb);
            return c < 0 ? -1 : c > 0 ? 1 : 0;
        }
    }

    /** version.json.whatsnewList → [{v,t}] 列表（v=版本号, t=该版更新说明）；缺字段返回空表。
     *  v2.8.0：版本号主键校验——非法 v（如旧版误写成日期的 2027-01-02）丢弃，同版本去重（一版本一条）。 */
    private static ArrayList<String[]> parseWhatsnewList(JSONObject j) {
        ArrayList<String[]> out = new ArrayList<>();
        JSONArray arr = j.optJSONArray("whatsnewList");
        if (arr == null) return out;
        java.util.HashSet<String> seen = new java.util.HashSet<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject it = arr.optJSONObject(i);
            if (it == null) continue;
            String v = it.optString("v", "").trim();
            if (v.startsWith("v") || v.startsWith("V")) v = v.substring(1).trim();
            String t = it.optString("t", "").trim();
            if (!v.matches("\\d+(?:\\.\\d+)+(?:-[0-9A-Za-z.]+)?")) continue; // 版本号主键，日期等非法值丢弃
            if (!seen.add(v)) continue;
            out.add(new String[]{v, t});
        }
        return out;
    }

    /** 区间过滤：返回 (from, to] 区间内更新内容的升序列表；
     *  from 为空视为全新安装 → 只取当前版本（to）说明 */
    private static ArrayList<String[]> whatsnewInterval(ArrayList<String[]> list, String from, String to) {
        ArrayList<String[]> picked = new ArrayList<>();
        if (from == null || from.trim().isEmpty()) {
            for (String[] it : list) {
                if (verCmp(it[0], to) == 0) { picked.add(it); break; }
            }
            return picked;
        }
        for (String[] it : list) {
            if (verCmp(it[0], from) > 0 && verCmp(it[0], to) <= 0) picked.add(it);
        }
        Collections.sort(picked, (x, y) -> verCmp(x[0], y[0]));
        return picked;
    }

    /** 更新/安装完成后首次打开弹「本次更新内容」（v2.6.0）：展示区间 (上次版本 → 当前版本]
     *  内容（数据 NAS /version.json.whatsnewList；NAS 离线静默，下次启动再试；
     *  shownFor 标记本版已展示）。全新安装（无上次版本记录）只展示当前版本说明。 */
    private void showWhatsnewIfUpdated(final String base) {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            final SharedPreferences sp = getSharedPreferences("ota", MODE_PRIVATE);
            final int curCode = pi.versionCode;
            final String curName = pi.versionName;
            final String prevName = sp.getString("lastVerName", "");
            sp.edit().putInt("lastVerCode", curCode).putString("lastVerName", curName).apply();
            if (curCode == sp.getInt("shownFor", 0)) return; // 该版本已展示过
            if (base == null || base.isEmpty()) return;
            final boolean fresh = prevName.isEmpty();
            new Thread(() -> {
                try {
                    JSONObject j = new JSONObject(httpGet(base + "/version.json"));
                    ArrayList<String[]> items = whatsnewInterval(parseWhatsnewList(j),
                            fresh ? "" : prevName, curName);
                    if (items.isEmpty()) {
                        // 清单无匹配段落（NAS 清单过旧）：不弹，本版不再重试
                        sp.edit().putInt("shownFor", curCode).apply();
                        return;
                    }
                    StringBuilder sb = new StringBuilder();
                    for (String[] it : items) sb.append("v").append(it[0]).append("\n").append(it[1]).append("\n\n");
                    final String body = sb.toString().trim();
                    final String title = fresh ? "小家庭 v" + curName + " 更新说明"
                            : "本次更新内容（v" + prevName + " → v" + curName + "）";
                    runOnUiThread(() -> {
                        try {
                            AlertDialog.Builder b = new AlertDialog.Builder(MainActivity.this)
                                    .setTitle(title).setPositiveButton("知道了", null);
                            int dp = (int) (getResources().getDisplayMetrics().density + 0.5f);
                            TextView tv = new TextView(MainActivity.this);
                            tv.setText(body);
                            tv.setTextSize(14);
                            tv.setLineSpacing(0, 1.25f);
                            tv.setPadding(6 * dp, 2 * dp, 6 * dp, 1 * dp);
                            ScrollView sv = new ScrollView(MainActivity.this);
                            sv.addView(tv);
                            b.setView(sv).show();
                        } catch (Exception e) {
                            // 弹窗失败不影响主流程；shownFor 仍写入避免重复尝试
                        }
                        sp.edit().putInt("shownFor", curCode).apply();
                    });
                } catch (Exception e) {
                    // NAS 不可达：静默，下次启动再试（shownFor 未写）
                }
            }).start();
        } catch (Exception e) { /* ignore */ }
    }

    /** 下载 APK 到外部私有目录 apk/update.apk，期间用进度弹窗展示百分比 */
    private void downloadApk(final String url, final int code) {
        File ext = getExternalFilesDir(null);
        final File dir = new File(ext != null ? ext : getFilesDir(), "apk");
        if (!dir.exists()) dir.mkdirs();
        final AlertDialog pd = new AlertDialog.Builder(this)
                .setTitle("正在下载更新").setMessage("0%").setCancelable(false).create();
        pd.show();
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(20000);
                if (c.getResponseCode() != 200) throw new IOException("HTTP " + c.getResponseCode());
                int total = c.getContentLength();
                InputStream in = c.getInputStream();
                File out = new File(dir, "update.apk");
                FileOutputStream fo = new FileOutputStream(out);
                byte[] buf = new byte[16384];
                long done = 0;
                int lastPct = -1, n;
                while ((n = in.read(buf)) > 0) {
                    fo.write(buf, 0, n);
                    done += n;
                    if (total > 0) {
                        final int pct = (int) (done * 100 / total);
                        if (pct != lastPct) {
                            lastPct = pct;
                            runOnUiThread(() -> pd.setMessage(pct + "%"));
                        }
                    }
                }
                fo.close();
                in.close();
                runOnUiThread(() -> {
                    pd.dismiss();
                    toast("下载完成，准备安装");
                    tryInstall(out, false);
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    pd.dismiss();
                    toast("下载失败：" + e.getMessage());
                });
            }
        }).start();
    }

    /** 调起系统安装器；Android 8+ 未授权「安装未知应用」时先跳系统授权页 */
    private void tryInstall(File f, boolean fromResume) {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            if (fromResume) { // 从授权页返回仍未授权：不再循环，提示后放弃
                toast("未授权安装应用，本次更新已取消");
                return;
            }
            pendingInstall = f.getAbsolutePath();
            toast("请在接下来的页面允许「小家庭」安装应用");
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getPackageName())));
            return;
        }
        Uri uri = Uri.parse("content://com.zhujiang.xiaojiating.fileprovider/apk/"
                + Uri.encode(f.getName()));
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(uri, "application/vnd.android.package-archive");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivity(i);
        } catch (Exception e) {
            toast("无法启动安装：" + e.getMessage());
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pendingInstall == null) return;
        File f = new File(pendingInstall);
        pendingInstall = null;
        if (f.exists()) tryInstall(f, true); // 授权成功回来 → 直接续装
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

    private String httpGet(String url) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(5000);
        c.setReadTimeout(5000);
        if (c.getResponseCode() != 200) throw new IOException("HTTP " + c.getResponseCode());
        BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), "UTF-8"));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) sb.append(line).append('\n'); // 保留换行（whatsnew 多行文本）
        r.close();
        return sb.toString();
    }

    /**
     * JS 调用的原生桥：把备份 JSON 写入应用私有目录下的 bak/ 文件夹。
     * （APK 安装目录本身只读，可写区域为应用数据目录 files/）
     */
    public class NativeBridge {

        @JavascriptInterface
        public String saveBackup(String json, String fileName) {
            try {
                File dir = new File(getFilesDir(), "bak");
                if (!dir.exists()) {
                    dir.mkdirs();
                }
                File out = new File(dir, fileName);
                FileOutputStream fos = new FileOutputStream(out);
                fos.write(json.getBytes("UTF-8"));
                fos.close();
                return out.getAbsolutePath();
            } catch (IOException e) {
                return "备份失败：" + e.getMessage();
            }
        }

        /** 保存二进制文件（如 PDF、图片），内容为 Base64 编码 */
        @JavascriptInterface
        public String saveBackupBase64(String base64, String fileName) {
            try {
                File dir = new File(getFilesDir(), "bak");
                if (!dir.exists()) {
                    dir.mkdirs();
                }
                File out = new File(dir, fileName);
                byte[] bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
                FileOutputStream fos = new FileOutputStream(out);
                fos.write(bytes);
                fos.close();
                return out.getAbsolutePath();
            } catch (Exception e) {
                return "保存失败：" + e.getMessage();
            }
        }

        /** 主页写入小组件数据（files/widget_data.json）并立即刷新桌面实例（复用 XjtWidgetUtil.saveData） */
        @JavascriptInterface
        public String saveWidgetData(String json) {
            return XjtWidgetUtil.saveData(MainActivity.this, json);
        }

        /** JS 调用（memo-todo 模块回放）：读取桌面操作队列（files/widget_ops.json），空返回 "[]" */
        @JavascriptInterface
        public String readWidgetOps() {
            return XjtWidgetUtil.readOps(MainActivity.this);
        }

        /** JS 调用（memo-todo 模块回放成功后）：清空桌面操作队列 */
        @JavascriptInterface
        public String clearWidgetOps() {
            return XjtWidgetUtil.clearOps(MainActivity.this);
        }

        /**
         * JS 调用（通讯录模块）：读取系统通讯录，返回 JSON 数组字符串 [{name, phone}]。
         * 未授权 READ_CONTACTS 时弹出系统权限申请并返回 "need-permission"（JS 端稍后重试）；
         * 按号码去重（去掉空格/横线后相同视为同号，保留首个），上限 2000 条。
         */
        @JavascriptInterface
        public String contactsRead() {
            if (checkSelfPermission(android.Manifest.permission.READ_CONTACTS)
                    != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{android.Manifest.permission.READ_CONTACTS}, 3001);
                return "need-permission";
            }
            try {
                org.json.JSONArray arr = new org.json.JSONArray();
                HashSet<String> seen = new HashSet<>();
                android.database.Cursor c = getContentResolver().query(
                        ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                        new String[]{
                                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                                ContactsContract.CommonDataKinds.Phone.NUMBER},
                        null, null,
                        ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " ASC");
                if (c != null) {
                    try {
                        while (c.moveToNext() && arr.length() < 2000) {
                            String name = c.getString(0);
                            String phone = c.getString(1);
                            if (phone == null) continue;
                            phone = phone.trim();
                            if (phone.isEmpty()) continue;
                            String key = phone.replace(" ", "").replace("-", "");
                            if (!seen.add(key)) continue; // 同号去重，保留首个
                            JSONObject o = new JSONObject();
                            o.put("name", name == null ? "" : name);
                            o.put("phone", phone);
                            arr.put(o);
                        }
                    } finally {
                        c.close();
                    }
                }
                return arr.toString();
            } catch (Exception e) {
                return "err:" + e.getMessage();
            }
        }

        /**
         * JS 调用（通讯录模块）：向系统通讯录写入一条联系人（姓名 + 手机号码）。
         * 未授权 WRITE_CONTACTS 时弹出系统权限申请并返回 "need-permission"；
         * 空 name/phone 返回 "err-empty"，成功返回 "ok"，异常返回 "err:" + 简短信息。
         */
        @JavascriptInterface
        public String contactInsert(final String name, final String phone) {
            String n = name == null ? "" : name.trim();
            String p = phone == null ? "" : phone.trim();
            if (n.isEmpty() || p.isEmpty()) return "err-empty";
            if (checkSelfPermission(android.Manifest.permission.WRITE_CONTACTS)
                    != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{android.Manifest.permission.WRITE_CONTACTS}, 3002);
                return "need-permission";
            }
            try {
                ArrayList<ContentProviderOperation> ops = new ArrayList<>();
                // 新建空 RawContact
                ops.add(ContentProviderOperation.newInsert(ContactsContract.RawContacts.CONTENT_URI)
                        .withValue(ContactsContract.RawContacts.ACCOUNT_TYPE, null)
                        .withValue(ContactsContract.RawContacts.ACCOUNT_NAME, null)
                        .build());
                // 姓名行
                ops.add(ContentProviderOperation.newInsert(ContactsContract.Data.CONTENT_URI)
                        .withValueBackReference(ContactsContract.Data.RAW_CONTACT_ID, 0)
                        .withValue(ContactsContract.Data.MIMETYPE,
                                ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE)
                        .withValue(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, n)
                        .build());
                // 手机号码行
                ops.add(ContentProviderOperation.newInsert(ContactsContract.Data.CONTENT_URI)
                        .withValueBackReference(ContactsContract.Data.RAW_CONTACT_ID, 0)
                        .withValue(ContactsContract.Data.MIMETYPE,
                                ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE)
                        .withValue(ContactsContract.CommonDataKinds.Phone.NUMBER, p)
                        .withValue(ContactsContract.CommonDataKinds.Phone.TYPE,
                                ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE)
                        .build());
                getContentResolver().applyBatch(ContactsContract.AUTHORITY, ops);
                return "ok";
            } catch (Exception e) {
                return "err:" + e.getMessage();
            }
        }

        /** JS 调用（memo-todo 提醒）：全量下发提醒清单（替换式排程），返回 "ok:N"/"err:..." */
        @JavascriptInterface
        public String setReminders(String json) {
            return ReminderHelper.setReminders(MainActivity.this, json);
        }

        /** JS 调用（memo-todo 提醒）：Android 13+ 申请通知权限；已授权/低版本返回 "ok"，弹申请返回 "requested" */
        @JavascriptInterface
        public String notifPermission() {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(
                    android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                // requestPermissions 必须在主线程调用（JS 桥跑在 JavaBridge 线程，旧版直调不可靠）
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 3003);
                    }
                });
                return "requested";
            }
            return "ok";
        }

        /** 提醒环境快照（2026-12-31）：JSON {notif:'granted'|'denied', exact:bool,
         *  battery:bool（电池优化白名单）, channel:'on'|'off'|'na'（通知渠道开关）}，
         *  JS 侧落 localStorage 供提醒设置页展示提示与「去设置」入口。
         *  国产 ROM 电池优化拦截 AlarmManager 是「权限已开但收不到提醒」的最常见根因，
         *  渠道被用户单独关闭是次常见根因（POST_NOTIFICATIONS granted 但渠道 off 静默）。 */
        @JavascriptInterface
        public String reminderEnv() {
            boolean notif = true;
            if (Build.VERSION.SDK_INT >= 33) {
                notif = checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                        == PackageManager.PERMISSION_GRANTED;
            }
            boolean exact = true;
            AlarmManager am = (AlarmManager) getSystemService(ALARM_SERVICE);
            if (Build.VERSION.SDK_INT >= 31 && am != null) exact = am.canScheduleExactAlarms();
            boolean battery = true;
            if (Build.VERSION.SDK_INT >= 23) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                battery = pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
            }
            String channel = "na";
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) {
                    NotificationChannel ch = nm.getNotificationChannel(ReminderHelper.CHANNEL);
                    channel = ch == null ? "na"
                            : (ch.getImportance() == NotificationManager.IMPORTANCE_NONE ? "off" : "on");
                }
            }
            JSONObject o = new JSONObject();
            try {
                o.put("notif", notif ? "granted" : "denied");
                o.put("exact", exact);
                o.put("battery", battery);
                o.put("channel", channel);
            } catch (Exception ignored) {
            }
            Log.i("Reminder", "提醒环境: notif=" + o.optString("notif") + " exact=" + exact
                    + " battery=" + battery + " channel=" + channel);
            return o.toString();
        }

        /** 打开电池优化白名单（2026-12-31 提醒修复）：优先弹系统确认框一键加白
         *  （REQUEST_IGNORE_BATTERY_OPTIMIZATIONS，用户点引导才弹，不主动打扰），
         *  ROM 不支持时回退电池优化列表页让用户手动找。 */
        @JavascriptInterface
        public void openBatterySettings() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 23) {
                            startActivity(new Intent(
                                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    Uri.parse("package:" + getPackageName())));
                            return;
                        }
                    } catch (Exception e) {
                        Log.w("Reminder", "请求电池优化白名单失败，回退设置列表页", e);
                    }
                    try {
                        startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                    } catch (Exception e) {
                        Log.w("Reminder", "打开电池优化设置失败", e);
                    }
                }
            });
        }

        /** JS 调用（memo-todo 我的页）：读取最近提醒调度日志（JSON 数组，时间正序；环形 ≤200 条） */
        @JavascriptInterface
        public String reminderLog() {
            return ReminderHelper.readLog(MainActivity.this);
        }

        /** 系统当前是否深色模式（2027-01-01 暗夜跟随系统修复）：读 uiMode NIGHT_MASK，
         *  不依赖 WebView 内核的 prefers-color-scheme（部分内核不实时更新导致跟随失效）。
         *  theme.js 在 auto 模式下经此拿真实系统状态计算 data-theme。 */
        @JavascriptInterface
        public boolean systemDark() {
            int mask = getResources().getConfiguration().uiMode
                    & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
            return mask == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        }

        /** 同步 APP 主题模式到原生（v2.8.0）：theme.js apply() 调用，写 xj_prefs/theme_mode，
         *  供 XjtWidgetUtil.isNight 让桌面组件跟随 APP 内手动浅/深/跟随系统设置；
         *  模式变化时刷新全部组件重绘配色（不变则跳过，避免每次页面加载重复刷新）。 */
        @JavascriptInterface
        public void setThemeMode(final String mode) {
            final String m = ("light".equals(mode) || "dark".equals(mode)) ? mode : "auto";
            final android.content.SharedPreferences sp = getSharedPreferences("xj_prefs", MODE_PRIVATE);
            if (m.equals(sp.getString("theme_mode", ""))) return;
            sp.edit().putString("theme_mode", m).apply();
            runOnUiThread(new Runnable() {
                @Override
                public void run() { refreshAllWidgets(); }
            });
        }

        /** 打开系统通知设置页（通知权限被拒后，提醒设置页引导入口；不主动反复弹窗） */
        @JavascriptInterface
        public void openNotifSettings() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                                .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                        startActivity(i);
                    } catch (Exception e) {
                        Log.w("Reminder", "打开通知设置失败", e);
                    }
                }
            });
        }

        /** 打开「闹钟和提醒」精确闹钟授权页（Android 12+ 未授权时到点可能延迟数分钟） */
        @JavascriptInterface
        public void openExactAlarmSettings() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 31) {
                            startActivity(new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                                    Uri.parse("package:" + getPackageName())));
                        }
                    } catch (Exception e) {
                        Log.w("Reminder", "打开精确闹钟设置失败", e);
                    }
                }
            });
        }
    }
}
