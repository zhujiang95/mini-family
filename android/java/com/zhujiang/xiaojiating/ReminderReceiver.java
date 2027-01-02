package com.zhujiang.xiaojiating;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** 提醒到点广播（AlarmManager 触发）→ 弹系统通知；渠道/点击跳转见 ReminderHelper.notifyItem。
 *  2026-12-31：触发事件写入持久化调度日志（排查「注册了但没触发」vs「触发了但没弹」）。
 *  2027-01-01（v2.6.2）：通知内容兜底——旧版残留 reminders.json 的条目可能 title 固定/为空，
 *  表现为通知空白或只显示固定提示；title/body 互为兜底，都空才退固定文案。 */
public class ReminderReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String id = intent.getStringExtra("id");
        String title = intent.getStringExtra("title");
        String body = intent.getStringExtra("body");
        if (isEmpty(title) && !isEmpty(body)) title = body;
        if (isEmpty(body)) body = isEmpty(title) ? "到点提醒，点击查看" : title;
        Log.i("ReminderHelper", "提醒触发: " + id + " " + title);
        // 到点触发事件写入持久化调度日志（2027-01-01 补：v2.3.0 设计有、实现遗漏——
        // 此前日志只有 reg/ok/fail，看不出「闹钟到底响没响」：有 reg 无 fire/ok
        // = 到点闹钟没触发，多为 ROM 电池策略拦截 AlarmManager）。
        // v2.6.6：fire 携带预期触发时间（rescheduleAll 排程时塞入 at extra）与事项内容
        long at = intent.getLongExtra("at", 0L);
        ReminderHelper.logEvent(context, "fire", id, at, title, "");
        ReminderHelper.notifyItem(context, id, title, body,
                intent.getStringExtra("tid")); // 通知点击直达条目详情
    }

    private static boolean isEmpty(String s) {
        return s == null || s.trim().isEmpty();
    }
}
