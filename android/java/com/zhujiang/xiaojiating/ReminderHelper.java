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

    /** JS 全量下发：替换持久化清单并重排全部闹钟（替换式，天然幂等），返回 "ok:N"/"err:..."
     *  2026-12-31 加固：1) 先按旧清单逐条撤闹钟+撤通知栏——旧版只遍历新清单 cancel，
     *  已删除/改时间/已完成条目的旧 PendingIntent 残留成幽灵提醒；2) 清单原子写（tmp+rename），
     *  损坏回退 .bak，不再整批提醒静默失效。 */
    public static String setReminders(Context ctx, String json) {
        try {
            List<JSONObject> list = new ArrayList<>();
            JSONArray arr = new JSONArray(json == null || json.isEmpty() ? "[]" : json);
            for (int i = 0; i < arr.length(); i++) list.add(arr.getJSONObject(i));
            List<JSONObject> old = load(ctx);
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am != null) {
                for (JSONObject o : old) {
                    cancelOne(ctx, am, o); // 撤旧闹钟
                    cancelPosted(ctx, o);  // 撤通知栏已挂通知（事项删除/完成后通知同步消失）
                }
            }
            save(ctx, list);
            rescheduleAll(ctx);
            Log.i(TAG, "setReminders ok: 新清单 " + list.size() + " 条，撤销旧 " + old.size() + " 条");
            return "ok:" + list.size();
        } catch (Exception e) {
            Log.w(TAG, "setReminders failed", e);
            return "err:" + e.getMessage();
        }
    }

    /** 撤掉该提醒已挂在通知栏的通知（id 与 notifyItem 一致） */
    private static void cancelPosted(Context ctx, JSONObject o) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(("n_" + o.optString("id", "")).hashCode());
        } catch (Exception e) {
            Log.w(TAG, "cancelPosted failed", e);
        }
    }

    /** 按持久化清单重排（APP 启动 / 开机 / 时间校准 / 全量替换调用；已过期条目不排） */
    public static void rescheduleAll(Context ctx) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            List<JSONObject> list = load(ctx);
            boolean exact = true;
            if (Build.VERSION.SDK_INT >= 31) exact = am.canScheduleExactAlarms();
            int scheduled = 0, skippedPast = 0;
            for (JSONObject o : list) {
                cancelOne(ctx, am, o); // 先撤后排：规则变更/提前量调整都按最新数据落位
                long ts = o.optLong("ts", 0);
                if (ts <= System.currentTimeMillis()) {
                    skippedPast++; // 过去时间系统不排程，错过提醒由页面打开时补提示
                    continue;
                }
                Intent i = new Intent(ctx, ReminderReceiver.class);
                i.putExtra("id", o.optString("id", ""));
                i.putExtra("title", o.optString("title", "待办提醒"));
                i.putExtra("body", o.optString("body", ""));
                i.putExtra("tid", o.optString("iid", "")); // 通知点击直达条目详情
                PendingIntent pi = PendingIntent.getBroadcast(ctx, o.optString("id", "").hashCode(), i,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, ts, pi);
                else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, ts, pi);
                scheduled++;
                Log.i(TAG, "排程 " + o.optString("id", "") + " @ " + ts
                        + " (+" + ((ts - System.currentTimeMillis()) / 1000) + "s)");
            }
            Log.i(TAG, "rescheduleAll: 共 " + list.size() + " 条，已排 " + scheduled
                    + "，过期跳过 " + skippedPast + "，精确闹钟="
                    + (exact ? "已授权" : "未授权（到点可能延迟数分钟）"));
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

    /** 发通知（ReminderReceiver 调用）；点击 → MainActivity 深链直达条目详情（tid 非空时），
     *  否则落四象限页。通知权限未授予时记录日志不发（静默失败是旧版「没提醒」的常见原因）。 */
    public static void notifyItem(Context ctx, String id, String title, String body, String tid) {
        try {
            if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(
                    android.Manifest.permission.POST_NOTIFICATIONS)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                Log.w(TAG, "通知未发送（通知权限未授予）: " + id + " " + title);
                return;
            }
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
            tap.putExtra("arg", (tid == null || tid.isEmpty()) ? "tab=quad" : "wt=openitem&tid=" + tid);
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
            Log.i(TAG, "通知已发出: " + id + " " + title + (tid == null || tid.isEmpty() ? "" : " (直达 " + tid + ")"));
        } catch (Exception e) {
            Log.w(TAG, "notifyItem failed", e);
        }
    }

    private static void save(Context ctx, List<JSONObject> list) {
        FileOutputStream fo = null;
        try {
            File dir = ctx.getFilesDir();
            File f = new File(dir, FILE);
            File tmp = new File(dir, FILE + ".tmp");
            File bak = new File(dir, FILE + ".bak");
            JSONArray arr = new JSONArray();
            for (JSONObject o : list) arr.put(o);
            byte[] data = arr.toString().getBytes("UTF-8");
            // 原子写：先写 tmp（写到磁盘）再 rename 覆盖；旧版直写 FILE，中途异常会截断文件，
            // 下次启动 load 解析失败返回空清单 → 全部提醒静默失效
            fo = new FileOutputStream(tmp);
            fo.write(data);
            fo.flush();
            fo.getFD().sync();
            fo.close();
            fo = null;
            if (f.exists()) {
                if (bak.exists()) bak.delete();
                f.renameTo(bak); // 上一版留作回退
            }
            if (!tmp.renameTo(f)) throw new IllegalStateException("rename failed");
            Log.i(TAG, "reminders.json 已保存 " + list.size() + " 条（原子写）");
        } catch (Exception e) {
            Log.w(TAG, "save failed", e);
        } finally {
            if (fo != null) {
                try {
                    fo.close();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static List<JSONObject> load(Context ctx) {
        List<JSONObject> out = loadOne(ctx, FILE);
        if (out == null) {
            // 主文件损坏/截断：回退 .bak（上一版留档），避免整批提醒静默失效
            out = loadOne(ctx, FILE + ".bak");
            if (out != null) Log.w(TAG, "reminders.json 解析失败，已回退 .bak");
        }
        return out == null ? new ArrayList<JSONObject>() : out;
    }

    private static List<JSONObject> loadOne(Context ctx, String name) {
        try {
            File f = new File(ctx.getFilesDir(), name);
            if (!f.exists()) return null;
            FileInputStream fi = new FileInputStream(f);
            BufferedReader r = new BufferedReader(new InputStreamReader(fi, "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            JSONArray arr = new JSONArray(sb.toString());
            List<JSONObject> out = new ArrayList<>();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null) out.add(o);
            }
            return out;
        } catch (Exception e) {
            Log.w(TAG, "load " + name + " failed", e);
            return null;
        }
    }
}
