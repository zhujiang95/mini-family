package com.zhujiang.xiaojiating;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** 提醒到点广播（AlarmManager 触发）→ 弹系统通知；渠道/点击跳转见 ReminderHelper.notifyItem。
 *  2026-12-31：触发事件写入持久化调度日志（排查「注册了但没触发」vs「触发了但没弹」）。 */
public class ReminderReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String id = intent.getStringExtra("id");
        String title = intent.getStringExtra("title");
        Log.i("ReminderHelper", "提醒触发: " + id + " " + title);
        ReminderHelper.notifyItem(context,
                id,
                title,
                intent.getStringExtra("body"),
                intent.getStringExtra("tid")); // 通知点击直达条目详情
    }
}
