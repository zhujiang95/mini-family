package com.zhujiang.xiaojiating;

import android.app.Activity;
import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Build;
import android.os.PowerManager;
import android.content.pm.PackageManager;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

/**
 * 桌面快捷新增弹窗（四象限组件「＋」，2026-12-29 桌面直操作）：
 * 半透明主题浮在当前桌面上方，内嵌 WebView 加载 assets/www/quad-add.html
 * （复用 roles.js + memo-todo store.js + widget-data.js，与 APP 同一份 localStorage），
 * 输入标题/选象限/选角色/设简单时间后保存：
 *   1. store.itemAdd/itemSetTime 写入 localStorage（单一数据源，等 APP 内同款写入路径）；
 *   2. AndroidBridge.saveWidgetData 重建 widget_data.json 快照并刷新桌面组件（立即可见）；
 *   3. AndroidBridge.appendWidgetOp 把 add 操作落入 widget_ops.json 队列，
 *      APP 打开时 widget-bridge.js 回放（本 Activity 的 WebView 与 APP 同 localStorage，
 *      实际上数据已就地写入，队列主要为「多设备同步标记 dirty 后统一推送」兜底）；
 *   4. closePopup 结束浮层回到桌面。
 * NO_HISTORY：从桌面按返回/完成即 finish，不留在任务栈里。
 */
public class QuadQuickAddActivity extends Activity {

    private WebView webView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 半透明浮层：不设内容视图背景，WebView 页面自身透明底 + 底部卡片
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        webView = new WebView(this);
        // WebView 默认自带不透明底色，会把页面遮罩叠成整屏灰幕、挡住桌面壁纸；
        // 设为透明后 rgba 遮罩直接与桌面混合，呈现真正的「桌面弹窗」效果
        webView.setBackgroundColor(Color.TRANSPARENT);
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // 与 MainActivity 的 WebView 共享 localStorage（同 origin）
        webView.addJavascriptInterface(new Bridge(), "AndroidBridge");
        webView.setWebViewClient(new WebViewClient());
        webView.loadUrl("file:///android_asset/www/quad-add.html");
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        // 必须显式 destroy（2026-12-31 修复）：快捷新增保存后毫秒级 finish，不 destroy 时
        // WebView 渲染器被粗暴回收，Chromium 的 localStorage 提交批次可能未落盘——
        // 保存的条目连同 dirty 标记一起丢失，APP 打开后同步便用服务器旧数据覆盖。
        if (webView != null) webView.destroy();
    }

    /** JS 桥：能力与 MainActivity 的 NativeBridge 对齐（写快照/队列），另加弹层关闭 */
    public class Bridge {

        /** 重建小组件快照并刷新桌面实例（quad-add.html 保存后调用） */
        @JavascriptInterface
        public String saveWidgetData(String json) {
            return XjtWidgetUtil.saveData(QuadQuickAddActivity.this, json);
        }

        /** 追加一条 add 操作到 widget_ops.json 队列（json = {op,text,q,roleId,time,ts}） */
        @JavascriptInterface
        public String appendWidgetOp(String json) {
            try {
                XjtWidgetUtil.appendOp(QuadQuickAddActivity.this, new org.json.JSONObject(json));
                return "ok";
            } catch (Exception e) {
                return "err:" + e.getMessage();
            }
        }

        /** 保存/取消完成：toast 后关闭浮层回桌面（主线程弹 toast） */
        @JavascriptInterface
        public void closePopup(final String msg) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (msg != null && !msg.isEmpty()) {
                        Toast.makeText(QuadQuickAddActivity.this, msg, Toast.LENGTH_SHORT).show();
                    }
                    finish();
                }
            });
        }

        /** JS 调用（memo-todo 提醒，2027-01-01 修复）：全量下发提醒清单并排程。
         *  此前弹窗桥缺此方法，store.js 的 scheduleReminders 静默跳过——桌面快捷新增
         *  设置的提醒既不注册闹钟也不写调度日志，主 APP 下次启动才补排（用户长期
         *  不打开主 APP 就一直不触发，调度日志为空）。补齐后保存即注册即记日志。 */
        @JavascriptInterface
        public String setReminders(String json) {
            return ReminderHelper.setReminders(QuadQuickAddActivity.this, json);
        }

        /** JS 调用（memo-todo 提醒）：Android 13+ 申请通知权限；已授权/低版本返回 "ok"。
         *  弹窗内首次设置提醒时触发（JS 侧 mt_notif_asked 只问一次，不重复打扰） */
        @JavascriptInterface
        public String notifPermission() {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(
                    android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                // requestPermissions 必须在主线程调用（JS 桥跑在 JavaBridge 线程）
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

        /** JS 调用（memo-todo 提醒）：环境快照 {notif,exact,battery,channel}，
         *  与 MainActivity.NativeBridge.reminderEnv 同口径，JS 侧落 localStorage */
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
            return o.toString();
        }
    }

    @Override
    public void onBackPressed() {
        super.onBackPressed(); // 取消即关闭浮层
    }
}
