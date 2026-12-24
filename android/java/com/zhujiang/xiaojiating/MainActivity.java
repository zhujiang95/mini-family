package com.zhujiang.xiaojiating;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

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

    /** 出厂默认数据中心地址（与 js/host.js DEFAULT_SERVER 保持一致） */
    private static final String DEFAULT_SERVER = "http://192.168.1.83:8090";

    private WebView webView;
    private boolean updateChecked = false; // 每次进程启动只检查一次
    private String pendingInstall = null;  // 已下载待安装的 APK；授权「安装未知应用」后回来自动续装

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // localStorage 必须开启，否则数据无法保存
        webView.addJavascriptInterface(new NativeBridge(), "AndroidBridge");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (updateChecked) return;
                updateChecked = true;
                // 应用打开即刷新小组件日期（XJWidget 由主页 JS 提供，未就绪时短路跳过）
                view.evaluateJavascript("window.XJWidget && XJWidget.push()", null);
                // 读用户配置的 NAS 地址（evaluateJavascript 返回 JSON 字面量，见 resolveServer）
                view.evaluateJavascript("localStorage.getItem('xj_server')",
                        v -> checkUpdate(resolveServer(v)));
            }
        });
        webView.loadUrl("file:///android_asset/www/index.html");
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
     * "null" = 从未配置过 → 用出厂默认；"" = 显式清空（本机模式）→ 返回 null 不检查更新。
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

    /** 后台拉取 version.json，比对版本号；有新版且未被用户跳过则弹窗询问 */
    private void checkUpdate(final String base) {
        if (base == null || base.isEmpty()) return;
        new Thread(() -> {
            try {
                JSONObject j = new JSONObject(httpGet(base + "/version.json"));
                int code = j.optInt("versionCode", 0);
                String name = j.optString("versionName", "");
                String apkUrl = j.optString("apkUrl", "");
                String whatsnew = j.optString("whatsnew", "").trim();
                if (code <= 0 || apkUrl.isEmpty() || name.isEmpty()) return;
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (code <= pi.versionCode) return; // 已是最新
                if (code <= getSharedPreferences("ota", MODE_PRIVATE).getInt("skip", 0)) return; // 用户跳过过
                final String cur = pi.versionName;
                runOnUiThread(() -> {
                    AlertDialog.Builder b = new AlertDialog.Builder(MainActivity.this)
                            .setTitle("发现新版本 " + name)
                            .setPositiveButton("立即更新", (d, w) -> downloadApk(base + "/" + apkUrl, code))
                            .setNegativeButton("下次再说", (d, w) ->
                                    getSharedPreferences("ota", MODE_PRIVATE)
                                            .edit().putInt("skip", code).apply());
                    if (whatsnew.isEmpty()) {
                        b.setMessage("当前版本 v" + cur + "，更新包将从家庭 NAS 直接下载。\n现在更新吗？");
                    } else {
                        // 展示版本差异更新内容（fpk/whatsnew.txt 随 version.json 发布）
                        int dp = (int) (getResources().getDisplayMetrics().density + 0.5f);
                        TextView tv = new TextView(MainActivity.this);
                        tv.setText("当前 v" + cur + " → 新版 v" + name + "\n\n" + whatsnew);
                        tv.setTextSize(14);
                        tv.setLineSpacing(0, 1.25f);
                        tv.setPadding(6 * dp, 2 * dp, 6 * dp, 1 * dp);
                        ScrollView sv = new ScrollView(MainActivity.this);
                        sv.addView(tv);
                        b.setView(sv);
                    }
                    b.show();
                });
            } catch (Exception e) {
                // 静默：无网络 / NAS 未就绪 / 无新版，不打扰正常使用
            }
        }).start();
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

        /** 主页写入小组件数据（files/widget_data.json）并立即刷新桌面实例 */
        @JavascriptInterface
        public String saveWidgetData(String json) {
            try {
                FileOutputStream fos = openFileOutput("widget_data.json", MODE_PRIVATE);
                fos.write(json.getBytes("UTF-8"));
                fos.close();
                XjtWidgetProvider.pushUpdate(MainActivity.this);
                return "ok";
            } catch (Exception e) {
                return "widget保存失败：" + e.getMessage();
            }
        }
    }
}
