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
    private static final String LOG_FILE = "reminder_log.json";
    private static final Object LOG_LOCK = new Object();
    private static final int LOG_MAX = 200; // 调度日志环形上限，防无限膨胀
    public static final String CHANNEL = "reminders";

    private ReminderHelper() {
    }

    /* ---------- 持久化调度日志（2026-12-31 修复）----------
     * 记录每条提醒的注册/触发/取消/失败状态到 filesDir/reminder_log.json（环形 ≤200 条），
     * 经 AndroidBridge.reminderLog() 供「我的」页查看——旧版只进 logcat，用户侧无从排查
     * 「到底注册没注册、触发没触发」。写失败仅 logcat，绝不影响提醒主链路。 */
    /** type: set 全量下发 / reg 已注册 / skip 过期跳过 / fire 到点触发 /
     *  ok 通知已发 / fail 失败（info=原因）/ cancel 撤销（info=原因）
     *  public（2027-01-01）：ReminderReceiver 的 fire 事件也经此记录 */
    public static void logEvent(Context ctx, String type, String id, long at, String info) {
        logEvent(ctx, type, id, at, null, info);
    }

    /** v2.6.6 增埋点：日志自带事项内容（title），页面反查失败也有据可查；
     *  at=预期触发时间（ms，reg/skip/fire 携带）。 */
    public static void logEvent(Context ctx, String type, String id, long at, String title, String info) {
        synchronized (LOG_LOCK) {
            FileOutputStream fo = null;
            try {
                // v2.6.6 修复「调度日志恒空」：日志文件不存在时 readFile 返回 null，
                // 旧代码 new JSONArray((String)null) 抛异常被吞 → reminder_log.json
                // 永远创建不出来 → 所有埋点（set/reg/skip/fire/ok/fail/cancel）全部静默失败。
                // 与 readLog 同保护：null 视为空数组。
                String s = readFile(new File(ctx.getFilesDir(), LOG_FILE));
                JSONArray arr = (s == null) ? new JSONArray() : new JSONArray(s);
                JSONObject o = new JSONObject();
                o.put("t", type);
                o.put("ts", System.currentTimeMillis());
                if (id != null && !id.isEmpty()) o.put("id", id);
                if (at > 0) o.put("at", at);
                if (title != null && !title.isEmpty()) o.put("title", title);
                if (info != null && !info.isEmpty()) o.put("info", info);
                arr.put(o);
                while (arr.length() > LOG_MAX) arr.remove(0);
                byte[] data = arr.toString().getBytes("UTF-8");
                File tmp = new File(ctx.getFilesDir(), LOG_FILE + ".tmp");
                fo = new FileOutputStream(tmp);
                fo.write(data);
                fo.flush();
                fo.getFD().sync();
                fo.close();
                fo = null;
                if (!tmp.renameTo(new File(ctx.getFilesDir(), LOG_FILE))) {
                    throw new IllegalStateException("rename failed");
                }
            } catch (Exception e) {
                Log.w(TAG, "logEvent failed", e);
            } finally {
                if (fo != null) {
                    try {
                        fo.close();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
    }

    /** JS 读取调度日志（JSON 数组，时间正序；UI 侧倒序展示最近记录） */
    public static String readLog(Context ctx) {
        synchronized (LOG_LOCK) {
            try {
                String s = readFile(new File(ctx.getFilesDir(), LOG_FILE));
                return s == null ? "[]" : new JSONArray(s).toString();
            } catch (Exception e) {
                return "[]"; // 损坏即视为空，UI 不展示旧账
            }
        }
    }

    /** 读文本文件；不存在返回 null，解析交给调用方 */
    private static String readFile(File f) {
        try {
            if (!f.exists()) return null;
            FileInputStream fi = new FileInputStream(f);
            BufferedReader r = new BufferedReader(new InputStreamReader(fi, "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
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
            // v2.6.6 埋点补齐：新清单已不含的旧条目逐条记 cancel（此前只有 set 汇总的 cancel=N，
            // 看不出具体撤了哪条提醒）
            java.util.Set<String> newIds = new java.util.HashSet<>();
            for (JSONObject o : list) newIds.add(o.optString("id", ""));
            for (JSONObject o : old) {
                String oid = o.optString("id", "");
                if (oid.isEmpty() || !newIds.contains(oid)) {
                    logEvent(ctx, "cancel", oid, 0, o.optString("title", ""), "removed");
                }
            }
            save(ctx, list);
            rescheduleAll(ctx);
            logEvent(ctx, "set", null, 0, "new=" + list.size() + ",cancel=" + old.size());
            Log.i(TAG, "setReminders ok: 新清单 " + list.size() + " 条，撤销旧 " + old.size() + " 条");
            return "ok:" + list.size();
        } catch (Exception e) {
            Log.w(TAG, "setReminders failed", e);
            logEvent(ctx, "fail", null, 0, "set:" + e.getMessage());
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
                    logEvent(ctx, "skip", o.optString("id", ""), ts, o.optString("title", ""), "past");
                    continue;
                }
                Intent i = new Intent(ctx, ReminderReceiver.class);
                i.putExtra("id", o.optString("id", ""));
                i.putExtra("title", o.optString("title", "待办提醒"));
                i.putExtra("body", o.optString("body", ""));
                i.putExtra("tid", o.optString("iid", "")); // 通知点击直达条目详情
                i.putExtra("at", ts); // 预期触发时间：fire 日志携带（v2.6.6 埋点）
                PendingIntent pi = PendingIntent.getBroadcast(ctx, o.optString("id", "").hashCode(), i,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, ts, pi);
                else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, ts, pi);
                scheduled++;
                logEvent(ctx, "reg", o.optString("id", ""), ts,
                        o.optString("title", ""), exact ? "exact" : "inexact");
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
     *  否则落四象限页。通知权限未授予时记录日志不发（静默失败是旧版「没提醒」的常见原因）。
     *  2027-01-01（v2.6.2）：title/body 兜底——通知必须携带事项内容，不允许空白通知
     *  （title 空→用 body，body 空→用 title，都空→固定文案；Receiver 已兜底，此处防御其他调用路径）。 */
    public static void notifyItem(Context ctx, String id, String title, String body, String tid) {
        try {
            if (title == null || title.trim().isEmpty()) {
                title = (body != null && !body.trim().isEmpty()) ? body : "备忘提醒";
            }
            if (body == null || body.trim().isEmpty()) body = "到点提醒，点击查看";
            if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(
                    android.Manifest.permission.POST_NOTIFICATIONS)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                Log.w(TAG, "通知未发送（通知权限未授予）: " + id + " " + title);
                logEvent(ctx, "fail", id, 0, title, "no_permission");
                return;
            }
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel(CHANNEL, "事项提醒",
                        NotificationManager.IMPORTANCE_HIGH);
                ch.enableVibration(true);
                nm.createNotificationChannel(ch);
                // 渠道被系统/用户关闭时 createNotificationChannel 不会恢复重要性（系统忽略），
                // 只能检测并引导用户去设置开启——这是「权限已给仍静默」的次常见根因
                NotificationChannel cur = nm.getNotificationChannel(CHANNEL);
                if (cur != null && cur.getImportance() == NotificationManager.IMPORTANCE_NONE) {
                    Log.w(TAG, "通知未发送（通知渠道已被关闭）: " + id);
                    logEvent(ctx, "fail", id, 0, title, "channel_off");
                    return;
                }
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
            logEvent(ctx, "ok", id, 0, title, "");
            Log.i(TAG, "通知已发出: " + id + " " + title + (tid == null || tid.isEmpty() ? "" : " (直达 " + tid + ")"));
        } catch (Exception e) {
            Log.w(TAG, "notifyItem failed", e);
            logEvent(ctx, "fail", id, 0, title, "notify:" + e.getMessage());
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
