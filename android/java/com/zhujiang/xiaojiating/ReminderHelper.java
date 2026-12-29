package com.zhujiang.xiaojiating;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.util.ArrayList;
import java.util.List;

/**
 * 事项提醒（memo-todo 模块，2026-12-29 需求三）：JS 全量下发提醒清单 →
 * filesDir/reminders.json 持久化 + AlarmManager 逐条排程（优先精确闹钟，
 * Android 12+ 未授权精确闹钟时自动降级为非精确，可能晚几分钟触发）；
 * 到点 ReminderReceiver 弹系统通知，点击跳转 MainActivity 四象限页。
 * 开机 / 时间校准由 BootReceiver 按持久化清单重排，APP 无需在前台。
 */
public final class ReminderHelper {
    private static final String TAG = "ReminderHelper";
    private static final String FILE = "reminders.json";
    public static final String CHANNEL = "reminders";

    private ReminderHelper() {
    }

    /** JS 全量下发：替换持久化清单并重排全部闹钟（替换式，天然幂等），返回 "ok:N"/"err:..." */
    public static String setReminders(Context ctx, String json) {
        try {
            List<JSONObject> list = new ArrayList<>();
            JSONArray arr = new JSONArray(json == null || json.isEmpty() ? "[]" : json);
            for (int i = 0; i < arr.length(); i++) list.add(arr.getJSONObject(i));
            save(ctx, list);
            rescheduleAll(ctx);
            return "ok:" + list.size();
        } catch (Exception e) {
            Log.w(TAG, "setReminders failed", e);
            return "err:" + e.getMessage();
        }
    }

    /** 按持久化清单重排（APP 启动 / 开机 / 时间校准调用；已过期条目不排） */
    public static void rescheduleAll(Context ctx) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            List<JSONObject> list = load(ctx);
            boolean exact = true;
            if (Build.VERSION.SDK_INT >= 31) exact = am.canScheduleExactAlarms();
            for (JSONObject o : list) {
                cancelOne(ctx, am, o); // 先撤后排：规则变更/提前量调整都按最新数据落位
                long ts = o.optLong("ts", 0);
                if (ts <= System.currentTimeMillis()) continue;
                Intent i = new Intent(ctx, ReminderReceiver.class);
                i.putExtra("id", o.optString("id", ""));
                i.putExtra("title", o.optString("title", "待办提醒"));
                i.putExtra("body", o.optString("body", ""));
                PendingIntent pi = PendingIntent.getBroadcast(ctx, o.optString("id", "").hashCode(), i,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, ts, pi);
                else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, ts, pi);
            }
        } catch (Exception e) {
            Log.w(TAG, "rescheduleAll failed", e);
        }
    }

    private static void cancelOne(Context ctx, AlarmManager am, JSONObject o) {
        Intent i = new Intent(ctx, ReminderReceiver.class);
        PendingIntent pi = PendingIntent.getBroadcast(ctx, o.optString("id", "").hashCode(), i,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        am.cancel(pi);
    }

    /** 发通知（ReminderReceiver 调用）；点击 → MainActivity 深链到备忘待办四象限页 */
    public static void notifyItem(Context ctx, String id, String title, String body) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel(CHANNEL, "事项提醒",
                        NotificationManager.IMPORTANCE_HIGH);
                ch.enableVibration(true);
                nm.createNotificationChannel(ch);
            }
            Intent tap = new Intent(ctx, MainActivity.class);
            tap.putExtra("open", "memo-todo");
            tap.putExtra("arg", "tab=quad");
            tap.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(ctx, ("tap_" + id).hashCode(), tap,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(ctx, CHANNEL)
                    : new Notification.Builder(ctx);
            b.setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setContentIntent(pi)
                    .setAutoCancel(true);
            if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
            nm.notify(("n_" + id).hashCode(), b.build());
        } catch (Exception e) {
            Log.w(TAG, "notifyItem failed", e);
        }
    }

    private static void save(Context ctx, List<JSONObject> list) {
        try {
            JSONArray arr = new JSONArray();
            for (JSONObject o : list) arr.put(o);
            File f = new File(ctx.getFilesDir(), FILE);
            FileOutputStream fo = new FileOutputStream(f);
            fo.write(arr.toString().getBytes("UTF-8"));
            fo.close();
        } catch (Exception e) {
            Log.w(TAG, "save failed", e);
        }
    }

    private static List<JSONObject> load(Context ctx) {
        List<JSONObject> out = new ArrayList<>();
        try {
            File f = new File(ctx.getFilesDir(), FILE);
            if (!f.exists()) return out;
            FileInputStream fi = new FileInputStream(f);
            BufferedReader r = new BufferedReader(new InputStreamReader(fi, "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            JSONArray arr = new JSONArray(sb.toString());
            for (int i = 0; i < arr.length(); i++) out.add(arr.getJSONObject(i));
        } catch (Exception e) {
            Log.w(TAG, "load failed", e);
        }
        return out;
    }
}
