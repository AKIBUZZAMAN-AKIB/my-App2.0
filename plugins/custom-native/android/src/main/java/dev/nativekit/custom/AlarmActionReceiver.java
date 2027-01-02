package dev.nativekit.custom;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class AlarmActionReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        String id = intent.getStringExtra("alarmId");
        AlarmDiag.log(context, "stop-action", id, "notification stop tapped");
        // The fallback (notification-only) alarm has no service: remove its insistent notification.
        if (id != null) {
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) manager.cancel(AlarmScheduler.requestCode(id, 41));
        }
        try {
            Intent service = new Intent(context, AlarmService.class).setAction(AlarmService.ACTION_STOP).putExtra("alarmId", id);
            context.startService(service);
        } catch (RuntimeException ignored) {
            // Service not running and the app is in the background (Android 8+ refuses the start):
            // there is nothing ringing to stop.
        }
    }
}
