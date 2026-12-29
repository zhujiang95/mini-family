package com.zhujiang.xiaojiating;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 提醒到点广播（AlarmManager 触发）→ 弹系统通知；渠道/点击跳转见 ReminderHelper.notifyItem */
public class ReminderReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        ReminderHelper.notifyItem(context,
                intent.getStringExtra("id"),
                intent.getStringExtra("title"),
                intent.getStringExtra("body"));
    }
}
