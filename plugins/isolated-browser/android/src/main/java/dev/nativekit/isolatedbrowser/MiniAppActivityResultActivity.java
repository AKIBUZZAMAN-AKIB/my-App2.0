package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Opens a system activity (document picker, contact picker, ...) for a mini app and returns
 * its result, in the HOST process. Like MiniAppRuntimePermissionActivity it is started with
 * FLAG_ACTIVITY_NEW_TASK and a one-time in-memory nonce, so the system UI opens above the
 * mini app's slot window (not behind it, in the host's own task) and a stale or forged
 * intent finds no pending entry and finishes at once.
 *
 * <p>The callback runs on the main thread exactly once: with the result, or with
 * RESULT_CANCELED when the activity goes away without one.
 */
public final class MiniAppActivityResultActivity extends Activity {
    static final String EXTRA_NONCE = "dev.nativekit.isolatedbrowser.activityResultNonce";
    private static final int REQUEST_CODE = 0x4e4c;

    interface Callback { void done(int resultCode, Intent data); }

    private static final class Pending {
        final Intent target;
        final Callback callback;
        Pending(Intent target, Callback callback) { this.target = target; this.callback = callback; }
    }

    private static final Map<String, Pending> pending = new ConcurrentHashMap<>();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private String nonce;
    private boolean answered;

    static void launch(Context context, Intent target, Callback callback) {
        String id = UUID.randomUUID().toString();
        pending.put(id, new Pending(target, callback));
        try {
            Intent intent = new Intent(context, MiniAppActivityResultActivity.class);
            intent.putExtra(EXTRA_NONCE, id);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION);
            context.startActivity(intent);
        } catch (Exception error) {
            Pending lost = pending.remove(id);
            if (lost != null) main.post(() -> lost.callback.done(Activity.RESULT_CANCELED, null));
        }
    }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) getWindow().setHideOverlayWindows(true);
        nonce = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_NONCE);
        Pending entry = nonce == null ? null : pending.get(nonce);
        if (entry == null) { finish(); return; }
        if (savedInstanceState == null) {
            try { startActivityForResult(entry.target, REQUEST_CODE); }
            catch (Exception error) { settle(Activity.RESULT_CANCELED, null); finish(); }
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_CODE) return;
        settle(resultCode, data);
        finish();
    }

    @Override protected void onDestroy() {
        if (!isChangingConfigurations()) settle(Activity.RESULT_CANCELED, null);
        super.onDestroy();
    }

    private void settle(int resultCode, Intent data) {
        if (answered || nonce == null) return;
        answered = true;
        Pending entry = pending.remove(nonce);
        if (entry == null) return;
        main.post(() -> entry.callback.done(resultCode, data));
    }
}
