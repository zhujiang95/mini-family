package com.zhujiang.xiaojiating;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 开机完成 / 时间校准 / 时区变化 → 按持久化清单重排提醒闹钟（APP 无需在前台）。
 * 排程数据在 files/reminders.json（由 JS 经 AndroidBridge.setReminders 全量维护）。
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String a = intent == null ? "" : intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(a)
                || Intent.ACTION_TIME_CHANGED.equals(a)
                || Intent.ACTION_TIMEZONE_CHANGED.equals(a)) {
            ReminderHelper.rescheduleAll(context);
        }
    }
}
