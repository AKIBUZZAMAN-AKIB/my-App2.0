package dev.nativekit.custom;

import android.app.AlarmManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        // LOCKED_BOOT_COMPLETED: re-arm before first unlock too (the store is in
        // device-protected storage and this receiver is directBootAware), so an
        // alarm due while the phone sits locked after a reboot still rings.
        if (Intent.ACTION_BOOT_COMPLETED.equals(action) || Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action) || "android.intent.action.QUICKBOOT_POWERON".equals(action)
                // The user just allowed "Alarms & reminders": alarms scheduled
                // while it was off were inexact; re-arm them as exact now.
                || "com.htc.intent.action.QUICKBOOT_POWERON".equals(action)
                || Intent.ACTION_TIMEZONE_CHANGED.equals(action)
                || Intent.ACTION_TIME_CHANGED.equals(action)
                || AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED.equals(action)) {
            new AlarmScheduler(context).restoreAll("boot:" + action);
        }
    }
}
