package dev.nativekit.custom;

import android.Manifest;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
// zxing-android-embedded keeps the IntentIntegrator/IntentResult helpers in
// the original zxing integration package (verified against the 4.3.0 aar).
import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import okio.BufferedSource;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "NativeKitCustom", permissions = {
    @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "recordAudio"),
    @Permission(strings = { Manifest.permission.CAMERA }, alias = "camera"),
    @Permission(strings = { "android.permission.POST_NOTIFICATIONS" }, alias = "postNotifications")
})
public class NativeKitCustomPlugin extends Plugin {
    private final Map<String, Call> streams = new ConcurrentHashMap<>();
    private final Map<String, OAuthCallbackSession> oauthCallbacks = new ConcurrentHashMap<>();
    private OkHttpClient http;
    private SecureStore secureStore;
    private BroadcastReceiver eventReceiver;
    // Text-to-speech engine, initialised lazily; calls that arrive before the
    // engine is ready are parked and replayed from the onInit callback.
    private TextToSpeech tts;
    private boolean ttsReady;
    private final List<Object[]> pendingTts = new ArrayList<>();

    @Override public void load() {
        secureStore = new SecureStore(getContext());
        http = new OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .writeTimeout(120, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build();
        eventReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                if (AlarmReceiver.FIRED_BROADCAST.equals(intent.getAction())) {
                    JSObject value = new JSObject();
                    value.put("id", intent.getStringExtra("alarmId"));
                    notifyListeners("nativeAlarmFired", value, true);
                } else if (LocationTrackingService.LOCATION_BROADCAST.equals(intent.getAction())) {
                    try { notifyListeners("nativeLocation", new JSObject(intent.getStringExtra("location")), true); }
                    catch (Exception ignored) {}
                }
            }
        };
        IntentFilter filter = new IntentFilter();
        filter.addAction(AlarmReceiver.FIRED_BROADCAST);
        filter.addAction(LocationTrackingService.LOCATION_BROADCAST);
        if (Build.VERSION.SDK_INT >= 33) getContext().registerReceiver(eventReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        else getContext().registerReceiver(eventReceiver, filter);
        // OEM swipe-away / force stop wipes AlarmManager but not our store: re-arm on every app start.
        try { new AlarmScheduler(getContext()).restoreAll(); } catch (Throwable t) { android.util.Log.e("NKAlarm", "restore on start failed", t); }
    }

    @Override public Boolean shouldOverrideLoad(Uri url) {
        if (url == null) return null;
        String scheme = url.getScheme();
        Uri appUri = Uri.parse(getBridge().getAppUrl());
        boolean localAppUrl = appUri.getHost() != null && appUri.getHost().equalsIgnoreCase(url.getHost())
            && appUri.getScheme() != null && appUri.getScheme().equalsIgnoreCase(scheme)
            && appUri.getPort() == url.getPort();
        if (localAppUrl) return null;
        if (("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
            && url.getHost() != null && getBridge().getAppAllowNavigationMask().matches(url.getHost())) return null;
        if ("about:srcdoc".equalsIgnoreCase(url.toString())) return null;
        // Prevent opaque App Browser frames from resetting their CSP through data/blob navigation,
        // making an unbrokered network request, or launching an external intent. Trusted code should
        // use an explicit native API (for example the Browser plugin) for external navigation.
        return true;
    }

    @Override protected void handleOnDestroy() {
        dictationActive = false;
        endDictationRecognizer();
        for (Call call : streams.values()) call.cancel();
        streams.clear();
        for (OAuthCallbackSession session : oauthCallbacks.values()) session.close();
        oauthCallbacks.clear();
        // Let a running folder write finish, but take no new work and free the thread.
        folderExecutor.shutdown();
        if (eventReceiver != null) {
            try { getContext().unregisterReceiver(eventReceiver); } catch (Exception ignored) {}
        }
        super.handleOnDestroy();
    }

    /**
     * Gate for biometric-gated tool approvals ("always_ask_biometric"). The
     * engine emits requireBiometric with the approval request; the workspace
     * calls this BEFORE responding, so a policy can no longer be satisfied by
     * a plain tap from whoever is holding the phone. Fails closed: any error,
     * missing hardware or a lockout rejects instead of approving.
     */
    @PluginMethod public void verifyBiometric(PluginCall call) {
        android.app.Activity activity = getActivity();
        if (activity == null || !(activity instanceof androidx.fragment.app.FragmentActivity)) {
            call.reject("Biometric verification is unavailable (no activity)");
            return;
        }
        // BiometricPrompt builds a fragment on the activity: it must be created
        // and shown on the main thread, not on the plugin's worker thread.
        activity.runOnUiThread(() -> showBiometricPrompt((androidx.fragment.app.FragmentActivity) activity, call));
    }

    private void showBiometricPrompt(androidx.fragment.app.FragmentActivity activity, PluginCall call) {
        try {
            androidx.biometric.BiometricManager manager = androidx.biometric.BiometricManager.from(getContext());
            int strength = android.os.Build.VERSION.SDK_INT >= 30
                ? androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
                : androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK;
            int can = manager.canAuthenticate(strength);
            if (can != androidx.biometric.BiometricManager.BIOMETRIC_SUCCESS) {
                String reason = biometricUnavailableText(can);
                call.reject("Biometric verification is unavailable: " + reason);
                return;
            }
            String title = call.getString("reason", "Confirm to continue");
            if (title == null || title.trim().isEmpty()) title = "Confirm to continue";
            // A biometric-only prompt (no device PIN/pattern fallback) MUST have a
            // non-empty negative button: without it build() throws
            // "Negative text must be set and non-empty", which is the error
            // users saw on every fingerprint-gated approval.
            androidx.biometric.BiometricPrompt.PromptInfo info =
                new androidx.biometric.BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle("Agent tool approval")
                    .setNegativeButtonText("Cancel")
                    .setAllowedAuthenticators(strength)
                    .setConfirmationRequired(false)
                    .build();
            final boolean[] settled = { false };
            androidx.biometric.BiometricPrompt prompt = new androidx.biometric.BiometricPrompt(
                activity,
                androidx.core.content.ContextCompat.getMainExecutor(getContext()),
                new androidx.biometric.BiometricPrompt.AuthenticationCallback() {
                    @Override public void onAuthenticationSucceeded(androidx.biometric.BiometricPrompt.AuthenticationResult result) {
                        if (settled[0]) return;
                        settled[0] = true;
                        JSObject out = new JSObject();
                        out.put("verified", true);
                        call.resolve(out);
                    }
                    @Override public void onAuthenticationError(int errorCode, CharSequence message) {
                        if (settled[0]) return;
                        settled[0] = true;
                        // 10 = user cancelled, 13 = Cancel button, 5 = cancelled by the system:
                        // the web side keeps the approval waiting for those.
                        call.reject("Biometric verification failed (" + errorCode + "): " + message, String.valueOf(errorCode));
                    }
                    @Override public void onAuthenticationFailed() {
                        // One finger that did not match is not an answer: the prompt stays up.
                    }
                });
            prompt.authenticate(info);
        } catch (Exception error) {
            call.reject("Biometric verification failed: " + (error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage()), error);
        }
    }

    private static String biometricUnavailableText(int code) {
        switch (code) {
            case androidx.biometric.BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE: return "no biometric hardware on this device";
            case androidx.biometric.BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE: return "biometric hardware is unavailable";
            case androidx.biometric.BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED: return "no fingerprint or face is enrolled";
            case androidx.biometric.BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED: return "a security update is required first";
            default: return "biometrics are locked out or unavailable (code " + code + ")";
        }
    }

    @PluginMethod public void checkAlarmCapabilities(PluginCall call) {
        call.resolve(alarmCapabilities());
    }

    /**
     * The capabilities object checkAlarmCapabilities returns.
     * requestExactAlarmAccess resolves the same object, so a caller
     * never has to guess the grant state from a void resolution.
     */
    private JSObject alarmCapabilities() {
        AlarmScheduler scheduler = new AlarmScheduler(getContext());
        // Android 14+: USE_FULL_SCREEN_INTENT is not auto-granted to a super-app; report the
        // real canUseFullScreenIntent() state (requestFullScreenIntentAccess opens Settings).
        boolean fullScreen = AlarmService.canUseFullScreenIntent(getContext());
        // SCHEDULE_EXACT_ALARM ("Alarms & reminders") gates every exact API, setAlarmClock()
        // included (targetSdk 31+); Android 14+ denies it by default for new installs
        // targeting 13+. Without it alarms are placed inexact and may be delayed by Doze.
        boolean exactGranted = scheduler.canScheduleExact();
        JSObject result = new JSObject();
        result.put("platform", "android");
        result.put("exact", exactGranted);
        result.put("exactPermissionGranted", exactGranted);
        result.put("fullScreen", fullScreen);
        result.put("fullScreenPermissionGranted", fullScreen);
        result.put("alarmKit", false);
        result.put("fallback", exactGranted ? "none" : "inexact-fallback");
        result.put("mode", exactGranted ? "alarm-clock" : "inexact-fallback");
        result.put("batteryOptimized", isBatteryOptimized());
        result.put("manufacturer", Build.MANUFACTURER);
        result.put("sdk", Build.VERSION.SDK_INT);
        boolean notificationsEnabled = true;
        try { notificationsEnabled = getContext().getSystemService(NotificationManager.class).areNotificationsEnabled(); } catch (Exception ignored) {}
        result.put("notificationsEnabled", notificationsEnabled);
        result.put("systemAlarmApp", canSetSystemAlarm());
        result.put("nativeReminders", true); // scheduleAlarm({ kind: "reminder" }) is supported
        return result;
    }

    /** Notification permission, channel, exact-alarm and battery state plus the scheduled native reminders (read by calendar-store reconcile). */
    @PluginMethod public void getReminderStatus(PluginCall call) {
        try {
            Context context = getContext();
            AlarmScheduler scheduler = new AlarmScheduler(context);
            JSObject result = new JSObject();
            result.put("nativeReminders", true);
            result.put("sdk", Build.VERSION.SDK_INT);
            result.put("notificationsEnabled", ReminderNotifier.notificationsAllowed(context));
            result.put("channelEnabled", ReminderNotifier.channelEnabled(context));
            result.put("exact", scheduler.canScheduleExact());
            result.put("exactPermissionGranted", scheduler.canScheduleExact());
            result.put("batteryOptimized", isBatteryOptimized());
            result.put("manufacturer", Build.MANUFACTURER);
            result.put("last", new JSObject(ReminderNotifier.lastResult(context).toString()));
            JSArray reminders = new JSArray();
            for (JSONObject item : scheduler.list()) {
                if (!AlarmScheduler.KIND_REMINDER.equals(item.optString("kind", AlarmScheduler.KIND_ALARM))) continue;
                JSONObject row = new JSONObject();
                row.put("id", item.optString("id"));
                row.put("title", item.optString("title"));
                row.put("at", item.optLong("scheduledAt"));
                row.put("mode", item.optString("platformMode"));
                row.put("exact", item.optBoolean("exact"));
                row.put("exactPermissionGranted", item.optBoolean("exactPermissionGranted"));
                row.put("armed", scheduler.isArmed(item.optString("id")));
                reminders.put(row);
            }
            if (Build.VERSION.SDK_INT >= 30) {
                try {
                    android.app.ActivityManager am = (android.app.ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
                    java.util.List<android.app.ApplicationExitInfo> exits = am.getHistoricalProcessExitReasons(null, 0, 1);
                    if (!exits.isEmpty()) {
                        result.put("lastExitReason", exits.get(0).getReason()); // 10 = REASON_USER_REQUESTED (force stop)
                        result.put("lastExitDescription", String.valueOf(exits.get(0).getDescription()));
                        result.put("lastExitAt", exits.get(0).getTimestamp());
                    }
                } catch (Throwable ignored) {}
            }
            result.put("reminders", reminders);
            call.resolve(result);
        } catch (Throwable error) { call.reject("Reminder status could not be read: " + error); }
    }

    /** Android 13+: shows the system "allow notifications" prompt (the native reminder path needs it itself). */
    @PluginMethod public void requestNotificationAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33 || ReminderNotifier.notificationsAllowed(getContext())) { call.resolve(); return; }
        try {
            requestPermissionForAlias("postNotifications", call, "notificationAccessResult");
        } catch (Throwable error) {
            if (Boolean.TRUE.equals(call.getBoolean("settingsFallback", false))) openNotificationSettingsInternal(call, false); else call.resolve();
        }
    }

    @PermissionCallback
    private void notificationAccessResult(PluginCall call) {
        // Denied twice: the system prompt no longer appears, so send the user to the settings page.
        if (!ReminderNotifier.notificationsAllowed(getContext()) && Boolean.TRUE.equals(call.getBoolean("settingsFallback", false))) { openNotificationSettingsInternal(call, false); return; }
        call.resolve();
    }

    /** Opens the app's notification settings, or the Event reminders channel page when channel is true. */
    @PluginMethod public void openNotificationSettings(PluginCall call) {
        openNotificationSettingsInternal(call, Boolean.TRUE.equals(call.getBoolean("channel", false)));
    }

    private void openNotificationSettingsInternal(PluginCall call, boolean channel) {
        try {
            Intent intent = new Intent(channel && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS : Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
            if (channel && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) intent.putExtra(Settings.EXTRA_CHANNEL_ID, ReminderNotifier.CHANNEL_ID);
            getActivity().startActivity(intent);
            call.resolve();
        } catch (Exception error) { call.reject("Unable to open notification settings", error); }
    }

    /** True while Android may put the app to sleep (Doze / OEM battery saver). */
    private boolean isBatteryOptimized() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false;
        try {
            android.os.PowerManager power = (android.os.PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            return power != null && !power.isIgnoringBatteryOptimizations(getContext().getPackageName());
        } catch (Exception ignored) { return false; }
    }

    @PluginMethod public void checkBatteryOptimization(PluginCall call) {
        JSObject result = new JSObject();
        result.put("optimized", isBatteryOptimized());
        result.put("manufacturer", Build.MANUFACTURER);
        call.resolve(result);
    }

    /**
     * Asks Android to stop putting the app to sleep ("Allow app to always run in background?").
     * Some phones (Xiaomi, Oppo, Vivo, Realme, Samsung with "deep sleeping apps"...) otherwise
     * stop the app when it is swiped away, and a stopped app's alarms are dropped. Falls back to
     * the battery-optimisation list when the direct prompt is not available.
     */
    @PluginMethod public void requestIgnoreBatteryOptimizations(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || !isBatteryOptimized()) { call.resolve(); return; }
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName()));
            getActivity().startActivity(intent);
            call.resolve();
            return;
        } catch (Exception ignored) {}
        try {
            getActivity().startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            call.resolve();
        } catch (Exception error) { call.reject("Unable to open battery optimisation settings", error); }
    }

    private boolean canSetSystemAlarm() {
        try {
            return new Intent(android.provider.AlarmClock.ACTION_SET_ALARM).resolveActivity(getContext().getPackageManager()) != null;
        } catch (Exception ignored) { return false; }
    }

    /**
     * Sets an alarm in the phone's own Clock app (AlarmClock.ACTION_SET_ALARM). The Clock app
     * owns it from then on: it rings even if this app is stopped or uninstalled. The intent only
     * carries an hour and minute (the Clock app picks the next time that hour comes round), plus
     * optional weekdays for a repeating alarm (Calendar.SUNDAY = 1 ... SATURDAY = 7). This app
     * cannot cancel or edit it afterwards. skipUi=true sets it without opening the Clock app.
     */
    @PluginMethod public void setSystemAlarm(PluginCall call) {
        Integer hour = call.getInt("hour");
        Integer minute = call.getInt("minute");
        if (hour == null || minute == null || hour < 0 || hour > 23 || minute < 0 || minute > 59) { call.reject("hour (0-23) and minute (0-59) are required"); return; }
        Intent intent = new Intent(android.provider.AlarmClock.ACTION_SET_ALARM)
            .putExtra(android.provider.AlarmClock.EXTRA_HOUR, hour)
            .putExtra(android.provider.AlarmClock.EXTRA_MINUTES, minute)
            .putExtra(android.provider.AlarmClock.EXTRA_SKIP_UI, call.getBoolean("skipUi", false))
            .putExtra(android.provider.AlarmClock.EXTRA_VIBRATE, call.getBoolean("vibrate", true));
        String message = call.getString("message");
        if (message != null && !message.isEmpty()) intent.putExtra(android.provider.AlarmClock.EXTRA_MESSAGE, message);
        JSArray days = call.getArray("days");
        if (days != null && days.length() > 0) {
            java.util.ArrayList<Integer> list = new java.util.ArrayList<>();
            for (int i = 0; i < days.length(); i++) {
                int d = days.optInt(i, 0);
                if (d >= 1 && d <= 7 && !list.contains(d)) list.add(d);
            }
            if (!list.isEmpty()) intent.putExtra(android.provider.AlarmClock.EXTRA_DAYS, list);
        }
        if (intent.resolveActivity(getContext().getPackageManager()) == null) { call.reject("No clock app on this phone accepts alarms", "NO_CLOCK_APP"); return; }
        try {
            getActivity().startActivity(intent);
            JSObject result = new JSObject();
            result.put("opened", true);
            call.resolve(result);
        } catch (Exception error) { call.reject("The clock app could not be opened", error); }
    }

    /**
     * Opens Settings > "Alarms & reminders" for this app (the SCHEDULE_EXACT_ALARM grant).
     * When the user grants it, Android sends ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED,
     * which BootReceiver handles by re-arming stored alarms as exact. No-op before Android 12
     * (exact alarms needed no permission) or when already granted.
     *
     * Resolves with the same capabilities object checkAlarmCapabilities
     * returns, read at resolve time: after opening Settings that still
     * says exact:false until the user actually grants it there (the
     * grant itself arrives via BootReceiver, and callers re-check
     * capabilities when they next need the state). Already-granted and
     * pre-Android-12 resolve with exact:true, so the result is never a
     * void callers must interpret.
     */
    @PluginMethod public void requestExactAlarmAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || new AlarmScheduler(getContext()).canScheduleExact()) {
            call.resolve(alarmCapabilities());
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + getContext().getPackageName()));
            getActivity().startActivity(intent);
            call.resolve(alarmCapabilities());
        } catch (Exception error) { call.reject("Unable to open exact alarm settings", error); }
    }

    @PluginMethod public void requestFullScreenIntentAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT < 34) { call.resolve(); return; }
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getContext().getPackageName()));
            getActivity().startActivity(intent);
            call.resolve();
        } catch (Exception error) { call.reject("Unable to open full-screen intent settings", error); }
    }

    @PluginMethod public void scheduleAlarm(PluginCall call) {
        String id = required(call, "id");
        String title = required(call, "title");
        Long at = call.getLong("at");
        if (id == null || title == null || at == null) { call.reject("id, title and numeric at are required"); return; }
        try {
            JSONObject alarm = new JSONObject();
            alarm.put("id", id);
            alarm.put("title", title);
            alarm.put("body", call.getString("body", ""));
            alarm.put("scheduledAt", at);
            alarm.put("repeatIntervalMinutes", call.getLong("repeatIntervalMinutes", 0L));
            alarm.put("fullScreen", call.getBoolean("fullScreen", false));
            alarm.put("sound", call.getString("sound", "default"));
            // "reminder" = notification only (AlarmReceiver -> ReminderNotifier); anything else = a ringing alarm.
            alarm.put("kind", AlarmScheduler.KIND_REMINDER.equals(call.getString("kind", AlarmScheduler.KIND_ALARM)) ? AlarmScheduler.KIND_REMINDER : AlarmScheduler.KIND_ALARM);
            JSObject extra = call.getObject("extra");
            if (extra != null) alarm.put("extra", extra);
            JSONObject result = new AlarmScheduler(getContext()).schedule(alarm, true);
            call.resolve(new JSObject(result.toString()));
        } catch (Exception error) { call.reject("Alarm could not be scheduled: " + error.getMessage(), error); }
    }

    @PluginMethod public void cancelAlarm(PluginCall call) {
        String id = required(call, "id");
        if (id == null) return;
        new AlarmScheduler(getContext()).cancel(id);
        call.resolve();
    }

    @PluginMethod public void listAlarms(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("alarms", new JSArray(new AlarmScheduler(getContext()).listJson().toString()));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Stored alarms could not be read", error);
        }
    }

    @PluginMethod public void stopRinging(PluginCall call) {
        getContext().startService(new Intent(getContext(), AlarmService.class).setAction(AlarmService.ACTION_STOP).putExtra("alarmId", call.getString("id", "")));
        call.resolve();
    }

    /**
     * F4b: cleartext streams only to a local endpoint (loopback / private LAN /
     * local name, e.g. a local LLM) — the same rule the provider-URL validator
     * uses. Link-local (169.254.0.0/16, cloud metadata), CGNAT and 0.0.0.0 are
     * deliberately not "local". Enforced natively so a bypassed JS gate cannot
     * send caller headers (which may carry credentials) in cleartext.
     */
    static boolean isLocalStreamHost(String host) {
        if (host == null) return false;
        String h = host.trim().toLowerCase(Locale.US);
        if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
        if (h.equals("localhost") || h.endsWith(".localhost") || h.endsWith(".local")) return true;
        String[] parts = h.split("\\.");
        if (parts.length == 4) {
            int[] v4 = new int[4];
            for (int i = 0; i < 4; i++) {
                try { v4[i] = Integer.parseInt(parts[i]); } catch (NumberFormatException e) { return false; }
                if (v4[i] < 0 || v4[i] > 255) return false;
            }
            return v4[0] == 127 || v4[0] == 10
                || (v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31)
                || (v4[0] == 192 && v4[1] == 168);
        }
        // IPv6 loopback / unique-local fc00::/7 (Uri.getHost strips brackets).
        return h.contains(":") && (h.equals("::1") || h.startsWith("fc") || h.startsWith("fd"));
    }

    @PluginMethod public void startSSE(PluginCall pluginCall) {
        String url = required(pluginCall, "url");
        if (url == null) return;
        Uri parsed = Uri.parse(url);
        String scheme = parsed.getScheme() == null ? "" : parsed.getScheme().toLowerCase(Locale.US);
        boolean allowed = "https".equals(scheme)
            || ("http".equals(scheme) && isLocalStreamHost(parsed.getHost()));
        if (!allowed || parsed.getHost() == null || parsed.getHost().isEmpty()) {
            pluginCall.reject("Streams must use https (http only for a local endpoint)");
            return;
        }
        String streamId = pluginCall.getString("streamId", UUID.randomUUID().toString());
        String method = pluginCall.getString("method", "GET").toUpperCase();
        String format = pluginCall.getString("format", "sse");
        Request.Builder builder = new Request.Builder().url(url);
        JSObject headers = pluginCall.getObject("headers");
        if (headers != null) {
            java.util.Iterator<String> keys = headers.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                builder.addHeader(key, String.valueOf(headers.opt(key)));
            }
        }
        if ("sse".equals(format) && (headers == null || !headers.has("Accept"))) builder.addHeader("Accept", "text/event-stream");
        String body = pluginCall.getString("body");
        if (!"GET".equals(method) && !"HEAD".equals(method)) {
            MediaType type = MediaType.parse(headers == null ? "application/json; charset=utf-8" : headers.optString("Content-Type", "application/json; charset=utf-8"));
            builder.method(method, RequestBody.create(body == null ? "" : body, type));
        } else builder.method(method, null);

        // Never follow an https->http downgrade redirect (headers would go
        // cleartext); same-scheme redirects still work unless disabled.
        OkHttpClient streamClient = pluginCall.getBoolean("disableRedirects", false)
            ? http.newBuilder().followRedirects(false).followSslRedirects(false).build()
            : http.newBuilder().followSslRedirects(false).build();
        Call stream = streamClient.newCall(builder.build());
        streams.put(streamId, stream);
        stream.enqueue(new Callback() {
            @Override public void onFailure(Call call, IOException error) {
                if (streams.remove(streamId) == null) return;
                JSObject event = streamEvent(streamId, format);
                event.put("message", error.getMessage());
                notifyListeners("nativeSSEError", event, true);
            }

            @Override public void onResponse(Call call, Response response) {
                try (ResponseBody responseBody = response.body()) {
                    if (!response.isSuccessful() || responseBody == null) {
                        JSObject event = streamEvent(streamId, format);
                        event.put("message", "HTTP " + response.code());
                        event.put("status", response.code());
                        notifyListeners("nativeSSEError", event, true);
                        return;
                    }
                    if ("text".equals(format)) readText(streamId, responseBody.source(), format);
                    else readLines(streamId, responseBody.source(), format);
                    if (streams.containsKey(streamId)) {
                        JSObject event = streamEvent(streamId, format);
                        event.put("status", response.code());
                        notifyListeners("nativeSSEEnd", event, true);
                    }
                } catch (Exception error) {
                    if (streams.containsKey(streamId)) {
                        JSObject event = streamEvent(streamId, format);
                        event.put("message", String.valueOf(error.getMessage()));
                        event.put("status", response.code());
                        notifyListeners("nativeSSEError", event, true);
                    }
                } finally { streams.remove(streamId); }
            }
        });
        JSObject result = new JSObject();
        result.put("streamId", streamId);
        pluginCall.resolve(result);
    }

    private void readText(String id, BufferedSource source, String format) throws IOException {
        Buffer buffer = new Buffer();
        while (streams.containsKey(id) && source.read(buffer, 8192) != -1) {
            String chunk = buffer.readUtf8();
            JSObject event = streamEvent(id, format);
            event.put("data", chunk);
            notifyListeners("nativeSSEData", event, true);
        }
    }

    private void readLines(String id, BufferedSource source, String format) throws IOException {
        if ("ndjson".equals(format)) {
            String line;
            while (streams.containsKey(id) && (line = source.readUtf8Line()) != null) {
                if (!line.trim().isEmpty()) {
                    JSObject event = streamEvent(id, format); event.put("data", line); notifyListeners("nativeSSEData", event, true);
                }
            }
            return;
        }
        StringBuilder data = new StringBuilder();
        String eventName = null;
        String eventId = null;
        String line;
        while (streams.containsKey(id) && (line = source.readUtf8Line()) != null) {
            if (line.isEmpty()) {
                if (data.length() > 0 || eventName != null || eventId != null) {
                    JSObject event = streamEvent(id, format);
                    event.put("data", data.length() > 0 ? data.substring(0, data.length() - 1) : "");
                    if (eventName != null) event.put("event", eventName);
                    if (eventId != null) event.put("id", eventId);
                    notifyListeners("nativeSSEData", event, true);
                }
                data.setLength(0); eventName = null; eventId = null; continue;
            }
            if (line.startsWith(":")) continue;
            int colon = line.indexOf(':');
            String field = colon < 0 ? line : line.substring(0, colon);
            String value = colon < 0 ? "" : line.substring(colon + 1).replaceFirst("^ ", "");
            if ("data".equals(field)) data.append(value).append('\n');
            else if ("event".equals(field)) eventName = value;
            else if ("id".equals(field)) eventId = value;
        }
    }

    @PluginMethod public void stopSSE(PluginCall call) {
        String id = required(call, "streamId");
        if (id == null) return;
        Call stream = streams.remove(id);
        if (stream != null) stream.cancel();
        call.resolve();
    }

    @PluginMethod public void secureSet(PluginCall call) {
        String key = required(call, "key"); String value = required(call, "value");
        if (key == null || value == null) return;
        try { secureStore.set(key, value); call.resolve(); } catch (Exception error) { call.reject("Secure storage write failed", error); }
    }

    @PluginMethod public void secureGet(PluginCall call) {
        String key = required(call, "key"); if (key == null) return;
        try { JSObject result = new JSObject(); result.put("value", secureStore.get(key)); call.resolve(result); }
        catch (Exception error) { call.reject("Secure storage read failed", error); }
    }

    @PluginMethod public void secureRemove(PluginCall call) { String key = required(call, "key"); if (key != null) { secureStore.remove(key); call.resolve(); } }
    @PluginMethod public void secureClear(PluginCall call) { secureStore.clear(); call.resolve(); }

    // Local crash-log export (audit F11 + Batch E). MainActivity's crash
    // logger writes redacted stack traces to internal filesDir/nk_crash.log
    // (rotated to nk_crash.log.1). This reads only those two files, caps the
    // returned text, and re-applies the same redaction before handing it to
    // JS, so the user can copy/download it from Settings. Nothing is sent
    // anywhere by this code; where the text goes is the user's choice.
    private static String redactCrashText(String text) {
        if (text == null) return "";
        String out = text.replaceAll("https?://\\S+", "<url>");
        out = out.replaceAll("/data/\\S+", "<path>");
        out = out.replaceAll("/storage/\\S+", "<path>");
        out = out.replaceAll("(?i)(api[_-]?key|token|secret|password|authorization)\\s*[:=]\\s*\\S+", "$1=<redacted>");
        return out;
    }

    @PluginMethod public void getCrashLog(PluginCall call) {
        try {
            java.io.File dir = getContext().getFilesDir();
            StringBuilder sb = new StringBuilder();
            long bytes = 0;
            for (String name : new String[] { "nk_crash.log.1", "nk_crash.log" }) {
                java.io.File f = new java.io.File(dir, name);
                if (!f.isFile()) continue;
                bytes += f.length();
                sb.append(new String(java.nio.file.Files.readAllBytes(f.toPath()),
                        java.nio.charset.StandardCharsets.UTF_8));
            }
            String text = redactCrashText(sb.toString());
            final int maxChars = 256 * 1024;
            if (text.length() > maxChars) text = text.substring(text.length() - maxChars);
            JSObject result = new JSObject();
            result.put("exists", bytes > 0);
            result.put("text", text);
            result.put("bytes", bytes);
            call.resolve(result);
        } catch (Exception error) { call.reject("Crash log read failed", error); }
    }

    @PluginMethod public void clearCrashLog(PluginCall call) {
        try {
            java.io.File dir = getContext().getFilesDir();
            for (String name : new String[] { "nk_crash.log.1", "nk_crash.log" }) {
                java.io.File f = new java.io.File(dir, name);
                if (f.exists()) f.delete();
            }
            call.resolve();
        } catch (Exception error) { call.reject("Crash log clear failed", error); }
    }

    @PluginMethod public void startBackgroundLocation(PluginCall call) {
        boolean foreground = ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        if (!foreground) { call.reject("Foreground location permission is required first"); return; }
        if (Build.VERSION.SDK_INT >= 29 && ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_BACKGROUND_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            call.reject("Grant 'Allow all the time' location access in app settings before starting background tracking"); return;
        }
        Intent service = new Intent(getContext(), LocationTrackingService.class).setAction(LocationTrackingService.ACTION_START)
            .putExtra("minTimeMs", call.getLong("minTimeMs", 30_000L))
            .putExtra("minDistanceM", call.getFloat("minDistanceM", 10f))
            .putExtra("maxBuffer", call.getInt("maxBuffer", 100));
        ContextCompat.startForegroundService(getContext(), service);
        JSObject result = new JSObject(); result.put("running", true); call.resolve(result);
    }

    @PluginMethod public void stopBackgroundLocation(PluginCall call) {
        getContext().startService(new Intent(getContext(), LocationTrackingService.class).setAction(LocationTrackingService.ACTION_STOP));
        call.resolve();
    }

    @PluginMethod public void getBackgroundLocationStatus(PluginCall call) {
        boolean foreground = ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        boolean background = Build.VERSION.SDK_INT < 29 || ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED;
        JSObject result = new JSObject();
        result.put("running", getContext().getSharedPreferences("nativekit_location_store", Context.MODE_PRIVATE).getBoolean("running", false));
        result.put("permission", foreground && background ? "granted" : foreground ? "foreground-only" : "denied");
        result.put("platform", "android");
        call.resolve(result);
    }

    @PluginMethod public void getBufferedLocations(PluginCall call) {
        String raw = getContext().getSharedPreferences("nativekit_location_store", Context.MODE_PRIVATE).getString("locations", "[]");
        JSObject result = new JSObject();
        try { result.put("locations", new JSArray(raw)); } catch (Exception ignored) { result.put("locations", new JSArray()); }
        call.resolve(result);
    }

    @PluginMethod public void clearBufferedLocations(PluginCall call) {
        getContext().getSharedPreferences("nativekit_location_store", Context.MODE_PRIVATE).edit().remove("locations").apply();
        call.resolve();
    }

    @PluginMethod public void openAppSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName()));
            getActivity().startActivity(intent);
            call.resolve();
        } catch (Exception error) { call.reject("Unable to open app settings", error); }
    }

    // ───────────────────────────────────────────────────────────────────────
    // Phase 2: speech, scanning and device-hardware tools
    // ───────────────────────────────────────────────────────────────────────

    @PluginMethod
    public void ttsSpeak(PluginCall call) {
        final String text = required(call, "text");
        if (text == null) return;
        if (text.length() > 5000) { call.reject("text is limited to 5000 characters"); return; }
        final String language = call.getString("language", "bn-BD");
        final double pitch = call.getDouble("pitch", 1.0);
        final double rate = call.getDouble("rate", 1.0);
        whenTtsReady(call, () -> {
            try {
                int availability = tts.setLanguage(Locale.forLanguageTag(language));
                if (availability == TextToSpeech.LANG_MISSING_DATA || availability == TextToSpeech.LANG_NOT_SUPPORTED) {
                    // Speaking anyway would play garbage or silence; report the
                    // missing voice so the caller can guide the user instead.
                    JSObject out = new JSObject();
                    out.put("queued", false);
                    out.put("languageSupported", false);
                    call.resolve(out);
                    return;
                }
                tts.setPitch((float) pitch);
                tts.setSpeechRate((float) rate);
                int result = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "nativekit-agent-" + System.currentTimeMillis());
                if (result == TextToSpeech.ERROR) { call.reject("The text-to-speech engine refused to speak"); return; }
                JSObject out = new JSObject();
                out.put("queued", true);
                out.put("languageSupported", true);
                call.resolve(out);
            } catch (Exception error) { call.reject("Speech failed: " + error.getMessage(), error); }
        });
    }

    /** Runs action once the TTS engine is ready; parks the call while the engine initialises. */
    private void whenTtsReady(PluginCall call, Runnable action) {
        if (ttsReady) { action.run(); return; }
        synchronized (pendingTts) { pendingTts.add(new Object[] { call, action }); }
        if (tts != null) return; // initialisation already in flight
        tts = new TextToSpeech(getContext(), status -> {
            ttsReady = status == TextToSpeech.SUCCESS;
            if (!ttsReady) tts = null; // allow a later call to re-initialise the engine
            List<Object[]> drained;
            synchronized (pendingTts) { drained = new ArrayList<>(pendingTts); pendingTts.clear(); }
            for (Object[] pair : drained) {
                PluginCall pending = (PluginCall) pair[0];
                if (pending == null) continue;
                if (!ttsReady) { pending.reject("Text-to-speech engine failed to initialise"); continue; }
                ((Runnable) pair[1]).run();
            }
        });
    }

    @PluginMethod
    public void ttsStop(PluginCall call) {
        try {
            if (tts != null) tts.stop();
            call.resolve();
        } catch (Exception error) { call.reject("Speech could not be stopped", error); }
    }

    @PluginMethod
    public void listenSpeech(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        if (!SpeechRecognizer.isRecognitionAvailable(getContext())) { call.reject("Speech recognition is not available on this device"); return; }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissionForAlias("recordAudio", call, "listenAfterPermission");
            return;
        }
        startListening(call);
    }

    @PermissionCallback
    private void listenAfterPermission(PluginCall call) {
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startListening(call);
        } else {
            call.reject("Microphone permission was denied");
        }
    }

    /** Maps SpeechRecognizer error codes to a message a person can act on. */
    private static String speechErrorText(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_NO_MATCH: return "no speech was matched — try speaking again a little louder";
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "no speech input was detected in time";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: return "microphone permission is missing";
            case SpeechRecognizer.ERROR_AUDIO: return "the microphone could not be recorded (another app may hold it)";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "the recognition service is busy; try again shortly";
            case SpeechRecognizer.ERROR_NETWORK: return "the recognition service needs network access which is unavailable";
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: return "the recognition service timed out on the network";
            case SpeechRecognizer.ERROR_SERVER: return "the recognition service returned a server error";
            case SpeechRecognizer.ERROR_CLIENT: return "the recognition client hit an internal error";
            default: return "speech recognition error " + error;
        }
    }

    private void startListening(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        final String language = call.getString("language", "bn-BD");
        double requested = call.getDouble("timeoutMs", 12000.0);
        final long timeoutMs = (long) Math.max(2000.0, Math.min(60000.0, requested));
        activity.runOnUiThread(() -> {
            try {
                final SpeechRecognizer recognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                final AtomicBoolean settled = new AtomicBoolean(false);
                final Handler handler = new Handler(Looper.getMainLooper());
                final Runnable timeout = () -> {
                    if (settled.compareAndSet(false, true)) {
                        recognizer.destroy();
                        call.reject("No speech was recognised before the timeout");
                    }
                };
                recognizer.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onResults(Bundle results) {
                        if (!settled.compareAndSet(false, true)) return;
                        handler.removeCallbacks(timeout);
                        recognizer.destroy();
                        ArrayList<String> texts = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                        float[] scores = results.getFloatArray(SpeechRecognizer.CONFIDENCE_SCORES);
                        JSObject out = new JSObject();
                        out.put("text", texts != null && !texts.isEmpty() ? texts.get(0) : "");
                        if (scores != null && scores.length > 0) out.put("confidence", (double) scores[0]);
                        call.resolve(out);
                    }

                    @Override
                    public void onError(int error) {
                        if (!settled.compareAndSet(false, true)) return;
                        recognizer.destroy();
                        call.reject("Speech recognition failed: " + speechErrorText(error));
                    }

                    @Override public void onReadyForSpeech(Bundle params) {}
                    @Override public void onBeginningOfSpeech() {}
                    @Override public void onRmsChanged(float rmsdB) {}
                    @Override public void onBufferReceived(byte[] buffer) {}
                    @Override public void onEndOfSpeech() {}
                    @Override public void onPartialResults(Bundle partialResults) {}
                    @Override public void onEvent(int eventType, Bundle params) {}
                });
                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language);
                intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false);
                recognizer.startListening(intent);
                handler.postDelayed(timeout, timeoutMs);
            } catch (Exception error) { call.reject("Speech recognition failed to start: " + error.getMessage(), error); }
        });
    }

    // ---- Composer dictation -------------------------------------------------
    // Android WebView exposes webkitSpeechRecognition but it never works there:
    // start() fails at once with "not-allowed", which the composer showed as
    // "Microphone access is blocked for this page." Dictation therefore runs on
    // the platform SpeechRecognizer, with partial results streamed as events:
    //   dictationPartial { text }  interim words of the current utterance
    //   dictationResult  { text }  a finished utterance
    //   dictationEnd     { reason?, error? }  dictation stopped
    // It keeps listening across pauses until stopDictation (or an error).
    private SpeechRecognizer dictationRecognizer;
    private boolean dictationActive;
    private String dictationLanguage = "bn-BD";

    @PluginMethod
    public void startDictation(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
            call.reject("Speech recognition is not available on this device (install or enable Google speech services)", "unavailable");
            return;
        }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissionForAlias("recordAudio", call, "dictateAfterPermission");
            return;
        }
        beginDictation(call);
    }

    @PermissionCallback
    private void dictateAfterPermission(PluginCall call) {
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            beginDictation(call);
        } else {
            call.reject("Microphone permission was denied. Allow it in Settings > Apps > this app > Permissions.", "permission-denied");
        }
    }

    private void beginDictation(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        dictationLanguage = call.getString("language", "bn-BD");
        activity.runOnUiThread(() -> {
            try {
                endDictationRecognizer();
                dictationActive = true;
                listenOnce();
                call.resolve();
            } catch (Exception error) {
                dictationActive = false;
                call.reject("Voice input failed to start: " + error.getMessage(), error);
            }
        });
    }

    /** One utterance; called again after each result while dictation is on. Main thread. */
    private void listenOnce() {
        if (!dictationActive) return;
        if (dictationRecognizer == null) {
            dictationRecognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
            dictationRecognizer.setRecognitionListener(new RecognitionListener() {
                @Override public void onPartialResults(Bundle partial) {
                    String text = firstText(partial);
                    if (text != null) { JSObject e = new JSObject(); e.put("text", text); notifyListeners("dictationPartial", e); }
                }
                @Override public void onResults(Bundle results) {
                    String text = firstText(results);
                    if (text != null && !text.isEmpty()) { JSObject e = new JSObject(); e.put("text", text); notifyListeners("dictationResult", e); }
                    listenOnce();
                }
                @Override public void onError(int error) {
                    // A pause with no words is not the end of dictation: listen again.
                    if (dictationActive && (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)) {
                        listenOnce();
                        return;
                    }
                    boolean wasActive = dictationActive;
                    dictationActive = false;
                    endDictationRecognizer();
                    JSObject e = new JSObject();
                    if (wasActive && error != SpeechRecognizer.ERROR_CLIENT) {
                        e.put("error", speechErrorText(error));
                        e.put("code", error);
                    }
                    notifyListeners("dictationEnd", e);
                }
                @Override public void onReadyForSpeech(Bundle params) {}
                @Override public void onBeginningOfSpeech() {}
                @Override public void onRmsChanged(float rmsdB) {}
                @Override public void onBufferReceived(byte[] buffer) {}
                @Override public void onEndOfSpeech() {}
                @Override public void onEvent(int eventType, Bundle params) {}
            });
        }
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, dictationLanguage);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getContext().getPackageName());
        dictationRecognizer.startListening(intent);
    }

    private static String firstText(Bundle bundle) {
        if (bundle == null) return null;
        ArrayList<String> texts = bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return texts != null && !texts.isEmpty() ? texts.get(0) : null;
    }

    private void endDictationRecognizer() {
        if (dictationRecognizer == null) return;
        try { dictationRecognizer.cancel(); } catch (Exception ignored) {}
        try { dictationRecognizer.destroy(); } catch (Exception ignored) {}
        dictationRecognizer = null;
    }

    @PluginMethod
    public void stopDictation(PluginCall call) {
        Activity activity = getActivity();
        Runnable stop = () -> {
            boolean wasActive = dictationActive;
            dictationActive = false;
            if (dictationRecognizer != null) {
                // stopListening delivers the words heard so far as a last result.
                try { dictationRecognizer.stopListening(); } catch (Exception ignored) {}
                final SpeechRecognizer r = dictationRecognizer;
                new Handler(Looper.getMainLooper()).postDelayed(() -> { if (dictationRecognizer == r) endDictationRecognizer(); }, 1500);
            }
            if (wasActive) { JSObject e = new JSObject(); e.put("reason", "stopped"); notifyListeners("dictationEnd", e); }
            call.resolve();
        };
        if (activity != null) activity.runOnUiThread(stop); else stop.run();
    }

    @PluginMethod
    public void scanQrCode(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissionForAlias("camera", call, "scanAfterPermission");
            return;
        }
        launchScanner(call);
    }

    @PermissionCallback
    private void scanAfterPermission(PluginCall call) {
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            launchScanner(call);
        } else {
            call.reject("Camera permission was denied");
        }
    }

    private void launchScanner(PluginCall call) {
        try {
            Intent intent = new IntentIntegrator(getActivity())
                .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
                .setBeepEnabled(true)
                .setPrompt("")
                .createScanIntent();
            startActivityForResult(call, intent, "scanQrResult");
        } catch (ActivityNotFoundException error) {
            call.reject("No barcode scanner is available on this device", error);
        } catch (Exception error) {
            call.reject("Scanner failed to start: " + error.getMessage(), error);
        }
    }

    @ActivityCallback
    private void scanQrResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) { call.reject("Scan was cancelled"); return; }
        IntentResult scan = IntentIntegrator.parseActivityResult(result.getResultCode(), result.getData());
        if (scan == null || scan.getContents() == null) { call.reject("Scan was cancelled"); return; }
        JSObject out = new JSObject();
        out.put("text", scan.getContents());
        out.put("format", scan.getFormatName());
        call.resolve(out);
    }

    @PluginMethod
    public void dialPhone(PluginCall call) {
        String number = required(call, "number");
        if (number == null) return;
        if (!number.replaceAll("[+\\d\\s().-]", "").isEmpty()) { call.reject("number may only contain digits, +, spaces and ( ) . -"); return; }
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        try {
            Intent intent = new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + number.trim().replaceAll("\\s+", "")));
            activity.startActivity(intent);
            call.resolve();
        } catch (Exception error) { call.reject("Dialer could not be opened", error); }
    }


    /**
     * Loopback OAuth callback listener. Desktop/CLI OAuth clients (Google
     * Antigravity/Gemini, Codex, xAI, Devin) redirect the system browser to
     * http://localhost:<port>/... after sign-in. On a phone nothing is
     * listening there by default, so Chrome shows ERR_CONNECTION_REFUSED and
     * the authorization code is stranded in the address bar. The app binds
     * that exact loopback port BEFORE opening the browser, captures the
     * code automatically, answers with a "return to the app" page, and
     * closes. Loopback only, one matching path+state, hard timeout.
     */
    private static final class OAuthCallbackSession {
        final String id;
        final int port;
        final String path;
        final String state;
        final long deadlineMs;
        final java.util.List<ServerSocket> servers = new java.util.concurrent.CopyOnWriteArrayList<>();
        PluginCall waitCall;
        JSObject result;
        String failure;
        volatile boolean closed;
        volatile boolean probeOk;
        volatile boolean keepAlive;
        volatile int requestsSeen;
        volatile String lastEvent = "listener starting";
        Runnable onFinish;
        void note(String event) { lastEvent = event; }

        OAuthCallbackSession(String id, int port, String path, String state, long timeoutMs) {
            this.id = id; this.port = port; this.path = path; this.state = state;
            this.deadlineMs = System.currentTimeMillis() + timeoutMs;
        }
        synchronized void finish(JSObject value, String error) {
            if (closed) return;
            result = value; failure = error; closed = true;
            PluginCall call = waitCall; waitCall = null;
            closeSocket();
            Runnable done = onFinish; onFinish = null;
            if (done != null) { try { done.run(); } catch (Exception ignored) {} }
            if (call != null) {
                if (error != null) call.reject(error); else call.resolve(value);
            }
        }
        void closeSocket() {
            for (ServerSocket server : servers) {
                try { server.close(); } catch (Exception ignored) {}
            }
        }
        void close() { finish(null, "OAuth callback listener was cancelled"); }
    }

    @PluginMethod
    public void startOAuthCallback(PluginCall call) {
        Integer port = call.getInt("port");
        String path = call.getString("path", "/");
        String state = call.getString("state", "");
        Integer timeoutMs = call.getInt("timeoutMs", 300000);
        if (port == null || port < 1024 || port > 65535) { call.reject("A loopback port between 1024 and 65535 is required"); return; }
        if (path == null || !path.startsWith("/") || path.length() > 256 || path.contains("?") || path.contains("#")) {
            call.reject("A callback path starting with / is required"); return;
        }
        if (state != null && state.length() > 512) { call.reject("OAuth state is too long"); return; }
        long timeout = Math.max(30000L, Math.min(600000L, timeoutMs == null ? 300000L : timeoutMs.longValue()));
        // One listener per port: a retry replaces the previous attempt.
        for (OAuthCallbackSession old : oauthCallbacks.values()) if (old.port == port) old.close();
        OAuthCallbackSession session = new OAuthCallbackSession(UUID.randomUUID().toString(), port, path, state == null ? "" : state, timeout);
        try {
            // Bind BOTH loopbacks: "localhost" may resolve to ::1 first in
            // Chrome; an IPv4-only listener can leave that attempt hanging.
            ServerSocket v4 = new ServerSocket(port, 4, InetAddress.getByName("127.0.0.1"));
            v4.setSoTimeout(1000);
            session.servers.add(v4);
            try {
                ServerSocket v6 = new ServerSocket(port, 4, InetAddress.getByName("::1"));
                v6.setSoTimeout(1000);
                session.servers.add(v6);
            } catch (Exception ignored) { /* IPv6 loopback unavailable; IPv4 still works */ }
        } catch (Exception error) {
            session.closeSocket();
            call.reject("Could not listen on localhost:" + port + " for the sign-in callback", error);
            return;
        }
        oauthCallbacks.put(session.id, session);
        session.onFinish = () -> {
            oauthCallbacks.remove(session.id);
            if (oauthCallbacks.isEmpty()) stopOAuthKeepAlive();
        };
        for (ServerSocket server : session.servers) {
            Thread thread = new Thread(() -> runOAuthCallback(session, server), "oauth-callback-" + port);
            thread.setDaemon(true);
            thread.start();
        }
        // Keep the process unfrozen while the browser is in front: without a
        // foreground service Android can freeze the backgrounded app, the
        // kernel still completes the localhost TCP handshake, and Chrome
        // spins forever waiting for an answer nobody sends (build-196).
        session.keepAlive = startOAuthKeepAlive(timeout);
        // Verify the listener actually answers BEFORE the browser opens:
        // a real loopback HTTP probe, not just a bound socket.
        session.probeOk = probeOAuthCallback(session);
        session.note(session.probeOk
            ? "listener verified on localhost:" + port + (session.keepAlive ? ", keep-alive on" : ", keep-alive unavailable")
            : "listener bound on localhost:" + port + " but self-probe did not answer");
        JSObject out = new JSObject();
        out.put("sessionId", session.id);
        out.put("port", port);
        out.put("listening", true);
        out.put("probeOk", session.probeOk);
        out.put("keepAlive", session.keepAlive);
        out.put("ipv6", session.servers.size() > 1);
        call.resolve(out);
    }

    @PluginMethod
    public void waitOAuthCallback(PluginCall call) {
        String sessionId = required(call, "sessionId");
        if (sessionId == null) return;
        OAuthCallbackSession session = oauthCallbacks.get(sessionId);
        if (session == null) { call.reject("OAuth callback listener is not running"); return; }
        synchronized (session) {
            if (session.closed) {
                oauthCallbacks.remove(sessionId);
                if (session.failure != null) call.reject(session.failure); else call.resolve(session.result);
                return;
            }
            call.setKeepAlive(true);
            session.waitCall = call;
        }
    }

    @PluginMethod
    public void cancelOAuthCallback(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        OAuthCallbackSession session = oauthCallbacks.remove(sessionId);
        if (session != null) session.close();
        JSObject out = new JSObject(); out.put("cancelled", session != null);
        call.resolve(out);
    }

    @PluginMethod
    public void getOAuthCallbackStatus(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        OAuthCallbackSession session = oauthCallbacks.get(sessionId);
        JSObject out = new JSObject();
        if (session == null) {
            out.put("running", false);
            out.put("lastEvent", "listener not running");
            call.resolve(out);
            return;
        }
        out.put("running", !session.closed);
        out.put("port", session.port);
        out.put("probeOk", session.probeOk);
        out.put("keepAlive", session.keepAlive);
        out.put("requestsSeen", session.requestsSeen);
        out.put("lastEvent", session.lastEvent);
        out.put("remainingMs", Math.max(0L, session.deadlineMs - System.currentTimeMillis()));
        call.resolve(out);
    }

    private boolean startOAuthKeepAlive(long timeoutMs) {
        try {
            Intent intent = new Intent(getContext(), OAuthCallbackService.class)
                .putExtra("timeoutMs", timeoutMs);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) getContext().startForegroundService(intent);
            else getContext().startService(intent);
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    private void stopOAuthKeepAlive() {
        try { getContext().stopService(new Intent(getContext(), OAuthCallbackService.class)); }
        catch (Exception ignored) {}
    }

    /** Real HTTP self-probe: proves the accept loop answers before sign-in. */
    private boolean probeOAuthCallback(OAuthCallbackSession session) {
        try (Socket probe = new Socket()) {
            probe.connect(new java.net.InetSocketAddress("127.0.0.1", session.port), 2000);
            probe.setSoTimeout(2000);
            OutputStream out = probe.getOutputStream();
            out.write(("GET /__oauth_probe HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.UTF_8));
            out.flush();
            BufferedReader reader = new BufferedReader(
                new InputStreamReader(probe.getInputStream(), StandardCharsets.UTF_8));
            String status = reader.readLine();
            return status != null && status.contains("404");
        } catch (Exception error) {
            return false;
        }
    }

    private void runOAuthCallback(OAuthCallbackSession session, ServerSocket server) {
        try {
            while (!session.closed && System.currentTimeMillis() < session.deadlineMs) {
                Socket socket;
                try { socket = server.accept(); }
                catch (SocketTimeoutException timeout) { continue; }
                try (Socket client = socket) {
                    client.setSoTimeout(2000);
                    try { client.setTcpNoDelay(true); } catch (Exception ignored) {}
                    BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                    String requestLine = reader.readLine();
                    session.requestsSeen++;
                    if (requestLine != null && requestLine.contains("/__oauth_probe")) {
                        writeOAuthCallbackPage(client, 404, "Waiting for sign-in", "Listener probe.");
                        continue;
                    }
                    session.note("browser reached localhost:" + session.port + ", checking callback");
                    // Drain headers (bounded) so the browser sees a clean reply.
                    String header; int drained = 0;
                    while ((header = reader.readLine()) != null && !header.isEmpty() && drained++ < 64) { /* discard */ }
                    JSObject parsed = parseOAuthCallbackRequest(requestLine, session);
                    if (parsed == null) {
                        session.note("ignored a localhost request that was not this sign-in callback (path/state mismatch)");
                        writeOAuthCallbackPage(client, 404, "Waiting for sign-in", "This address is not the sign-in callback. Return to the app and try again.");
                        continue;
                    }
                    session.note("sign-in callback captured");
                    boolean ok = parsed.optString("error", "").isEmpty();
                    writeOAuthCallbackPage(client, 200,
                        ok ? "Sign-in complete" : "Sign-in failed",
                        ok ? "Sign-in captured. Returning to the app\u2026 If this tab stays open, close it and return to the app." : "Return to the app and try again.");
                    oauthCallbacks.remove(session.id);
                    session.finish(parsed, null);
                    return;
                } catch (Exception ignored) {
                    // A stray local request must not kill the real callback wait.
                }
            }
            if (!session.closed) {
                oauthCallbacks.remove(session.id);
                session.finish(null, "Timed out waiting for the browser sign-in callback");
            }
        } catch (Exception error) {
            oauthCallbacks.remove(session.id);
            session.finish(null, "OAuth callback listener stopped: " + error.getMessage());
        } finally {
            session.closeSocket();
        }
    }

    private static JSObject parseOAuthCallbackRequest(String requestLine, OAuthCallbackSession session) {
        if (requestLine == null || requestLine.length() > 16384) return null;
        String[] parts = requestLine.split(" ");
        if (parts.length < 2 || !"GET".equals(parts[0])) return null;
        String target = parts[1];
        int q = target.indexOf('?');
        String requestPath = q >= 0 ? target.substring(0, q) : target;
        // Zed-style callbacks land on / with token params; callers pass "/"
        // to accept the root. Other providers must match their exact path.
        if (!session.path.equals(requestPath)) return null;
        Map<String, String> params = new java.util.HashMap<>();
        if (q >= 0) {
            for (String pair : target.substring(q + 1).split("&")) {
                int eq = pair.indexOf('=');
                try {
                    String key = URLDecoder.decode(eq >= 0 ? pair.substring(0, eq) : pair, "UTF-8");
                    String value = eq >= 0 ? URLDecoder.decode(pair.substring(eq + 1), "UTF-8") : "";
                    if (key.length() <= 128 && value.length() <= 8192) params.put(key, value);
                } catch (Exception ignored) {}
            }
        }
        String returnedState = params.getOrDefault("state", "");
        if (!session.state.isEmpty() && !session.state.equals(returnedState)) return null;
        if (!params.containsKey("code") && !params.containsKey("error")
            && !params.containsKey("access_token")) return null;
        JSObject out = new JSObject();
        out.put("url", "http://127.0.0.1:" + session.port + target);
        out.put("code", params.getOrDefault("code", ""));
        out.put("state", returnedState);
        out.put("error", params.getOrDefault("error", ""));
        JSONObject all = new JSONObject();
        for (Map.Entry<String, String> e : params.entrySet()) {
            try { all.put(e.getKey(), e.getValue()); } catch (Exception ignored) {}
        }
        out.put("params", all);
        return out;
    }

    private static void writeOAuthCallbackPage(Socket client, int status, String title, String message) {
        try {
            boolean complete = "Sign-in complete".equals(title);
            // Auto-close attempt + return deep link. A Custom Tab opened
            // by intent usually refuses window.close(), so the page also
            // offers an explicit "Return to the app" link (myapp:// scheme
            // registered in the manifest) and says plainly that closing
            // the tab by hand is fine — sign-in is already captured.
            String body = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
                + "<title>" + title + "</title><body style='font-family:system-ui;padding:2rem;text-align:center'>"
                + "<h1>" + title + "</h1><p>" + message + "</p>"
                + (complete
                    ? "<p><a href='myapp://oauth-return' style='display:inline-block;padding:.75rem 1.25rem;border-radius:999px;background:#111;color:#fff;text-decoration:none;font-weight:600'>Return to the app</a></p>"
                      + "<script>setTimeout(function(){try{window.close();}catch(e){}},350);</script>"
                    : "")
                + "</body>";
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            OutputStream out = client.getOutputStream();
            String head = "HTTP/1.1 " + status + (status == 200 ? " OK" : " Not Found")
                + "\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: " + bytes.length
                + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
            out.write(head.getBytes(StandardCharsets.UTF_8));
            out.write(bytes);
            out.flush();
        } catch (Exception ignored) {}
    }

    /**
     * Opens a URL in the app chosen by the system (normally the browser).
     * Unlike window.open() from the WebView — which Android drops silently
     * unless a WebChromeClient implements onCreateWindow — this either opens
     * the URL or rejects the call so the tool can report a real error.
     * The scheme allowlist is enforced here, at the boundary, not trusted to
     * the JS caller: https (matching iOS) plus the tel:/mailto:/sms: links a
     * page may legitimately hand to the system. file:, content:, intent: and
     * other apps' custom schemes are refused.
     */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = required(call, "url");
        if (url == null) return;
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        try {
            Uri uri = Uri.parse(url.trim());
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
            boolean allowed = "https".equals(scheme) || "tel".equals(scheme)
                || "mailto".equals(scheme) || "sms".equals(scheme);
            if (!allowed || url.length() > 8192) {
                call.reject("Only https:, tel:, mailto: and sms: URLs can be opened");
                return;
            }
            if ("https".equals(scheme) && (uri.getHost() == null || uri.getHost().isEmpty())) {
                call.reject("A valid https: url is required");
                return;
            }
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            String tabsPackage = "https".equals(scheme) ? customTabsPackage(activity) : null;
            if (tabsPackage != null) {
                // Custom Tab: in-app look (app-colored toolbar) + bottom-sheet slide
                // instead of a full app switch into the browser. Deliberately no
                // session/warmup AIDL — that would need the androidx.browser
                // dependency; this plain-intent path keeps dependencies at zero.
                intent.setPackage(tabsPackage);
                intent.putExtra("android.support.customtabs.extra.SESSION", (android.os.Parcelable) null);
                intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", 0xFF07111F);
            }
            try {
                android.app.ActivityOptions options = android.app.ActivityOptions.makeCustomAnimation(
                    activity, R.anim.nativekit_ct_slide_up_in, R.anim.nativekit_ct_none);
                activity.startActivity(intent, options.toBundle());
            } catch (Exception animationFailure) {
                activity.startActivity(intent);
            }
            call.resolve();
        } catch (Exception error) { call.reject("No app on this device could open that URL", error); }
    }

    // Default browser first (so cookies/sessions behave as the user expects), then
    // any installed Custom Tabs provider; null means plain ACTION_VIEW fallback.
    private static String customTabsPackage(android.content.Context context) {
        try {
            android.content.pm.PackageManager pm = context.getPackageManager();
            Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com"));
            android.content.pm.ResolveInfo defaultHandler = pm.resolveActivity(view, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY);
            if (defaultHandler != null && defaultHandler.activityInfo != null
                && !"android".equals(defaultHandler.activityInfo.packageName)
                && supportsCustomTabs(pm, defaultHandler.activityInfo.packageName)) {
                return defaultHandler.activityInfo.packageName;
            }
            Intent service = new Intent("android.support.customtabs.action.CustomTabsService");
            java.util.List<android.content.pm.ResolveInfo> services = pm.queryIntentServices(service, 0);
            if (services != null) {
                for (android.content.pm.ResolveInfo info : services) {
                    if (info.serviceInfo != null && !"android".equals(info.serviceInfo.packageName)) {
                        return info.serviceInfo.packageName;
                    }
                }
            }
        } catch (Exception ignored) {}
        return null;
    }

    private static boolean supportsCustomTabs(android.content.pm.PackageManager pm, String packageName) {
        try {
            Intent service = new Intent("android.support.customtabs.action.CustomTabsService");
            service.setPackage(packageName);
            java.util.List<android.content.pm.ResolveInfo> handlers = pm.queryIntentServices(service, 0);
            return handlers != null && !handlers.isEmpty();
        } catch (Exception error) { return false; }
    }

    @PluginMethod
    public void composeSms(PluginCall call) {
        String number = required(call, "number");
        if (number == null) return;
        String body = call.getString("body", "");
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        try {
            Intent intent = new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + number.trim().replaceAll("\\s+", "")));
            if (body != null && !body.isEmpty()) intent.putExtra("sms_body", body);
            activity.startActivity(intent);
            call.resolve();
        } catch (Exception error) { call.reject("SMS composer could not be opened", error); }
    }

    @PluginMethod
    public void setTorch(PluginCall call) {
        Boolean on = call.getBoolean("on");
        if (on == null) { call.reject("on (boolean) is required"); return; }
        try {
            CameraManager cameras = (CameraManager) getContext().getSystemService(Context.CAMERA_SERVICE);
            if (cameras == null) { call.reject("No camera service is available"); return; }
            String chosen = null;
            for (String id : cameras.getCameraIdList()) {
                CameraCharacteristics characteristics = cameras.getCameraCharacteristics(id);
                Integer facing = characteristics.get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK
                        && Boolean.TRUE.equals(characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE))) { chosen = id; break; }
            }
            if (chosen == null) { call.reject("No back camera with a flash unit was found"); return; }
            cameras.setTorchMode(chosen, on);
            call.resolve();
        } catch (Exception error) { call.reject("Torch could not be toggled: " + error.getMessage(), error); }
    }

    @PluginMethod
    public void batteryStatus(PluginCall call) {
        try {
            JSObject out = new JSObject();
            Intent battery = getContext().registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (battery != null) {
                int level = battery.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = battery.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
                if (level >= 0 && scale > 0) out.put("percent", level * 100 / scale);
                int status = battery.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
                out.put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL);
                int plugged = battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1);
                out.put("plugged", plugged == BatteryManager.BATTERY_PLUGGED_AC || plugged == BatteryManager.BATTERY_PLUGGED_USB || plugged == BatteryManager.BATTERY_PLUGGED_WIRELESS);
            }
            BatteryManager manager = (BatteryManager) getContext().getSystemService(Context.BATTERY_SERVICE);
            if (manager != null && !out.has("percent")) {
                Integer capacity = manager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
                if (capacity != null && capacity > 0 && capacity <= 100) out.put("percent", capacity.intValue());
            }
            call.resolve(out);
        } catch (Exception error) { call.reject("Battery status could not be read", error); }
    }

    // ── Shared folders (FolderAccess.java) ─────────────────────────────────
    // Storage Access Framework only: ACTION_OPEN_DOCUMENT_TREE + persisted URI
    // grants. No MANAGE_EXTERNAL_STORAGE, no media permissions.
    private FolderAccess folderAccess;
    private final java.util.concurrent.ExecutorService folderExecutor = java.util.concurrent.Executors.newSingleThreadExecutor();

    private synchronized FolderAccess folders() {
        if (folderAccess == null) folderAccess = new FolderAccess(getContext());
        return folderAccess;
    }

    private interface FolderJob { JSObject run() throws Exception; }

    private void folderRun(PluginCall call, FolderJob job) {
        if (folderExecutor.isShutdown()) { call.reject("The app is closing", "FAILED"); return; }
        folderExecutor.execute(() -> {
            try {
                call.resolve(job.run());
            } catch (FolderAccess.FolderException error) {
                call.reject(error.getMessage(), error.code);
            } catch (SecurityException error) {
                call.reject("Android no longer grants access to this folder", "REVOKED");
            } catch (Exception error) {
                call.reject("Folder operation failed: " + error.getMessage(), "FAILED");
            }
        });
    }

    private static JSObject jsFrom(org.json.JSONObject json) throws org.json.JSONException { return new JSObject(json.toString()); }

    @PluginMethod
    public void folderAdd(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available", "FAILED"); return; }
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
            startActivityForResult(call, intent, "folderAddResult");
        } catch (ActivityNotFoundException error) {
            call.reject("This phone has no folder picker", "UNSUPPORTED");
        } catch (Exception error) {
            call.reject("The folder picker could not be opened", "FAILED");
        }
    }

    @ActivityCallback
    private void folderAddResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.reject("No folder was picked", "CANCELLED");
            return;
        }
        final Uri tree = result.getData().getData();
        final int flags = result.getData().getFlags();
        final String mode = call.getString("mode", "read");
        folderRun(call, () -> {
            org.json.JSONObject added = folders().add(tree, flags, mode);
            JSObject out = new JSObject();
            org.json.JSONArray all = folders().list();
            for (int i = 0; i < all.length(); i++) {
                org.json.JSONObject row = all.optJSONObject(i);
                if (row != null && added.optString("id").equals(row.optString("id"))) out.put("folder", jsFrom(row));
            }
            return out;
        });
    }

    @PluginMethod
    public void folderList(PluginCall call) {
        folderRun(call, () -> {
            JSObject out = new JSObject();
            out.put("folders", new JSArray(folders().list().toString()));
            return out;
        });
    }

    @PluginMethod
    public void folderSetMode(PluginCall call) {
        final String id = call.getString("id", "");
        final String mode = call.getString("mode", "read");
        folderRun(call, () -> { folders().setMode(id, mode); JSObject out = new JSObject(); out.put("mode", "readwrite".equals(mode) ? "readwrite" : "read"); return out; });
    }

    @PluginMethod
    public void folderRemove(PluginCall call) {
        final String id = call.getString("id", "");
        folderRun(call, () -> { JSObject out = new JSObject(); out.put("removed", folders().remove(id)); return out; });
    }

    @PluginMethod
    public void folderListDir(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        final int limit = call.getInt("limit", 200);
        folderRun(call, () -> jsFrom(folders().listDir(id, path, limit)));
    }

    @PluginMethod
    public void folderStat(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        folderRun(call, () -> jsFrom(folders().stat(id, path)));
    }

    @PluginMethod
    public void folderRead(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        final long offset = Math.max(0L, call.getLong("offset", 0L));
        final int length = call.getInt("length", 262144);
        folderRun(call, () -> jsFrom(folders().read(id, path, offset, length)));
    }

    @PluginMethod
    public void folderWrite(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        final String data = call.getString("data", ""); final boolean overwrite = Boolean.TRUE.equals(call.getBoolean("overwrite", false));
        folderRun(call, () -> jsFrom(folders().write(id, path, data, overwrite)));
    }

    @PluginMethod
    public void folderMkdir(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        folderRun(call, () -> jsFrom(folders().mkdir(id, path)));
    }

    @PluginMethod
    public void folderDelete(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        final boolean recursive = Boolean.TRUE.equals(call.getBoolean("recursive", false));
        folderRun(call, () -> jsFrom(folders().delete(id, path, recursive)));
    }

    @PluginMethod
    public void folderMove(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        final String to = call.getString("to", ""); final boolean overwrite = Boolean.TRUE.equals(call.getBoolean("overwrite", false));
        folderRun(call, () -> jsFrom(folders().move(id, path, to, overwrite)));
    }

    @PluginMethod
    public void folderCopyToWorkspace(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        final String dest = call.getString("dest", ""); final boolean overwrite = Boolean.TRUE.equals(call.getBoolean("overwrite", false));
        final long max = call.getLong("maxBytes", 268435456L);
        final String copyId = call.getString("copyId", "");
        folderRun(call, () -> jsFrom(folders().copyToWorkspace(id, path, dest, overwrite, max, copyId, copyProgress(copyId))));
    }

    @PluginMethod
    public void folderCopyFromWorkspace(PluginCall call) {
        final String id = call.getString("id", ""); final String src = call.getString("src", "");
        final String path = call.getString("path", ""); final boolean overwrite = Boolean.TRUE.equals(call.getBoolean("overwrite", false));
        final long max = call.getLong("maxBytes", 268435456L);
        final String copyId = call.getString("copyId", "");
        folderRun(call, () -> jsFrom(folders().copyFromWorkspace(id, src, path, overwrite, max, copyId, copyProgress(copyId))));
    }

    /**
     * Stops a running copy. Runs right here, not on the folder queue: the copy
     * holds that queue until it ends, so a queued cancel would wait for it.
     */
    @PluginMethod
    public void folderCancelCopy(PluginCall call) {
        JSObject res = new JSObject();
        res.put("cancelled", folders().cancelCopy(call.getString("copyId", "")));
        call.resolve(res);
    }

    private FolderAccess.CopyProgress copyProgress(String copyId) {
        if (copyId == null || copyId.isEmpty()) return null;
        return (id, bytes, total) -> {
            JSObject e = new JSObject();
            e.put("copyId", id);
            e.put("bytes", bytes);
            e.put("total", total);
            notifyListeners("folderCopyProgress", e);
        };
    }

    @PluginMethod
    public void folderFind(PluginCall call) {
        final String id = call.getString("id", ""); final String path = call.getString("path", "");
        final String query = call.getString("query", ""); final int limit = call.getInt("limit", 50);
        final int maxDepth = Math.max(1, Math.min(32, call.getInt("maxDepth", 16)));
        folderRun(call, () -> jsFrom(folders().find(id, path, query, limit, maxDepth)));
    }

    @PluginMethod
    public void pickDocument(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("No foreground activity is available"); return; }
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            startActivityForResult(call, intent, "pickDocumentResult");
        } catch (Exception error) { call.reject("Document picker could not be opened", error); }
    }

    @ActivityCallback
    private void pickDocumentResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) { call.reject("No file was picked"); return; }
        // The copy can reach 25 MB; ActivityResult callbacks arrive on the main
        // thread, so the stream work moves to a worker thread (PluginCall
        // resolve/reject is thread-safe).
        final Uri data = result.getData().getData();
        Thread copier = new Thread(() -> copyPickedDocument(call, data), "nativekit-pick-copy");
        copier.setDaemon(true);
        copier.start();
    }

    private void copyPickedDocument(PluginCall call, Uri uri) {
        try {
            if (uri == null) { call.reject("No file was picked"); return; }
            String name = "picked-" + Long.toHexString(System.currentTimeMillis());
            Cursor cursor = null;
            try {
                cursor = getContext().getContentResolver().query(uri, null, null, null, null);
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (nameIndex >= 0) {
                        String displayName = cursor.getString(nameIndex);
                        if (displayName != null && !displayName.trim().isEmpty()) name = displayName.trim();
                    }
                }
            } finally {
                if (cursor != null) cursor.close();
            }
            String safe = name.replaceAll("[^A-Za-z0-9 ._()-]", "_");
            if (safe.isEmpty()) safe = "picked.bin";
            if (safe.length() > 120) {
                int dot = safe.lastIndexOf('.');
                String ext = dot > 0 ? safe.substring(dot) : "";
                safe = safe.substring(0, Math.max(1, 110 - ext.length())) + ext;
            }
            File dir = new File(getContext().getFilesDir(), "agent/workspace/picked");
            if (!dir.exists() && !dir.mkdirs()) { call.reject("Could not create the workspace picked directory"); return; }
            File target = new File(dir, safe);
            if (target.exists()) target = new File(dir, Long.toHexString(System.currentTimeMillis()) + "-" + safe);
            try (InputStream in = getContext().getContentResolver().openInputStream(uri);
                 OutputStream out = new FileOutputStream(target)) {
                if (in == null) { call.reject("The picked file could not be opened"); return; }
                byte[] buffer = new byte[16384];
                long total = 0;
                int read;
                while ((read = in.read(buffer)) > 0) {
                    out.write(buffer, 0, read);
                    total += read;
                    if (total > 26214400L) throw new java.io.IOException("picked file exceeds the 25 MB limit");
                }
            }
            JSObject out2 = new JSObject();
            out2.put("path", "picked/" + target.getName());
            out2.put("bytes", target.length());
            call.resolve(out2);
        } catch (Exception error) { call.reject("The picked file could not be saved: " + error.getMessage(), error); }
    }

    /**
     * Saves bytes as a real file in the phone's public Downloads folder
     * (Downloads/<subfolder>/<name>), where the Files app shows it.
     *
     * Android 10+ goes through MediaStore.Downloads: no storage permission is
     * needed or asked for, which is why a granted "Files and media" permission
     * never helped the old path (a raw write into public Documents, refused by
     * scoped storage with "Missing parent directory"). Android 9 and older use
     * the legacy public folder with WRITE_EXTERNAL_STORAGE (maxSdkVersion 28).
     * Input: { name, data (base64), mimeType?, subfolder? }.
     * Resolves { uri, path, name }.
     */
    @PluginMethod
    public void saveToDownloads(PluginCall call) {
        String rawName = required(call, "name");
        if (rawName == null) return;
        String data = call.getString("data");
        if (data == null) { call.reject("data is required"); return; }
        String mimeType = call.getString("mimeType", "application/octet-stream");
        String subfolder = call.getString("subfolder", "MyApp").replaceAll("[^A-Za-z0-9 ._-]", "_");
        String name = rawName.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]", "_");
        if (name.trim().isEmpty()) name = "export-" + System.currentTimeMillis();
        final String fileName = name;
        final String folder = subfolder.trim().isEmpty() ? "MyApp" : subfolder.trim();
        final byte[] bytes;
        try {
            int comma = data.indexOf(',');
            String b64 = data.startsWith("data:") && comma > 0 ? data.substring(comma + 1) : data;
            bytes = android.util.Base64.decode(b64, android.util.Base64.DEFAULT);
        } catch (IllegalArgumentException error) { call.reject("data is not valid base64", error); return; }
        new Thread(() -> {
            try {
                JSObject out = new JSObject();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    android.content.ContentResolver resolver = getContext().getContentResolver();
                    android.content.ContentValues values = new android.content.ContentValues();
                    values.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, fileName);
                    values.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, mimeType);
                    values.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS + "/" + folder);
                    values.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1);
                    Uri collection = android.provider.MediaStore.Downloads.getContentUri(android.provider.MediaStore.VOLUME_EXTERNAL_PRIMARY);
                    Uri item = resolver.insert(collection, values);
                    if (item == null) { call.reject("Android refused to create the file in Downloads"); return; }
                    try (OutputStream os = resolver.openOutputStream(item)) {
                        if (os == null) throw new java.io.IOException("No output stream for " + item);
                        os.write(bytes);
                    } catch (Exception writeError) {
                        resolver.delete(item, null, null);
                        throw writeError;
                    }
                    values.clear();
                    values.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0);
                    resolver.update(item, values, null, null);
                    String shownName = fileName;
                    try (Cursor c = resolver.query(item, new String[] { android.provider.MediaStore.MediaColumns.DISPLAY_NAME }, null, null, null)) {
                        if (c != null && c.moveToFirst()) shownName = c.getString(0);
                    } catch (Exception ignored) { /* keep the requested name */ }
                    out.put("uri", item.toString());
                    out.put("name", shownName);
                    out.put("path", "Download/" + folder + "/" + shownName);
                } else {
                    if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                        call.reject("Storage permission is needed to save into Downloads on this Android version", "PERMISSION_DENIED");
                        return;
                    }
                    File dir = new File(android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS), folder);
                    if (!dir.isDirectory() && !dir.mkdirs()) { call.reject("Could not create " + dir.getAbsolutePath()); return; }
                    File target = new File(dir, fileName);
                    String base = fileName, ext = "";
                    int dot = fileName.lastIndexOf('.');
                    if (dot > 0) { base = fileName.substring(0, dot); ext = fileName.substring(dot); }
                    for (int i = 1; target.exists() && i < 1000; i++) target = new File(dir, base + " (" + i + ")" + ext);
                    try (FileOutputStream os = new FileOutputStream(target)) { os.write(bytes); }
                    android.media.MediaScannerConnection.scanFile(getContext(), new String[] { target.getAbsolutePath() }, new String[] { mimeType }, null);
                    out.put("uri", Uri.fromFile(target).toString());
                    out.put("name", target.getName());
                    out.put("path", "Download/" + folder + "/" + target.getName());
                }
                call.resolve(out);
            } catch (Exception error) {
                call.reject("Could not save into Downloads: " + error.getMessage(), error);
            }
        }, "nativekit-save-download").start();
    }

    @PluginMethod
    public void clipboardSetText(PluginCall call) {
        String text = required(call, "text");
        if (text == null) return;
        try {
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            if (clipboard == null) { call.reject("No clipboard service is available"); return; }
            clipboard.setPrimaryClip(ClipData.newPlainText("agent", text));
            call.resolve();
        } catch (Exception error) { call.reject("Clipboard write failed: " + error.getMessage(), error); }
    }

    @PluginMethod
    public void clipboardGetText(PluginCall call) {
        try {
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            JSObject out = new JSObject();
            out.put("text", "");
            if (clipboard != null && clipboard.hasPrimaryClip()) {
                android.content.ClipDescription description = clipboard.getPrimaryClipDescription();
                if (description != null && description.hasMimeType(android.content.ClipDescription.MIMETYPE_TEXT_PLAIN)) {
                    CharSequence text = clipboard.getPrimaryClip().getItemAt(0).coerceToText(getContext());
                    if (text != null) out.put("text", text.toString());
                }
            }
            call.resolve(out);
        } catch (Exception error) { call.reject("Clipboard read failed: " + error.getMessage(), error); }
    }

    private String required(PluginCall call, String key) {
        String value = call.getString(key);
        if (value == null || value.isEmpty()) { call.reject(key + " is required"); return null; }
        return value;
    }

    private JSObject streamEvent(String streamId, String format) {
        JSObject event = new JSObject(); event.put("streamId", streamId); event.put("format", format); return event;
    }
}
