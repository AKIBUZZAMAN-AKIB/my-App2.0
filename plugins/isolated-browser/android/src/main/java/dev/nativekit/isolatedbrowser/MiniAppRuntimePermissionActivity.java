package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Asks Android for runtime permissions (RECORD_AUDIO, CAMERA, location) on behalf of a mini
 * app, in the HOST process. Mini-app slots share the host's UID, so the grant covers their
 * WebViews, but a slot never requests it itself: the host opens this activity only after the
 * user approved the capability in its own trusted prompt (MiniAppTrustedUiActivity).
 *
 * <p>Opened with a one-time in-memory nonce, like the trusted UI; the callback runs on the
 * main thread exactly once, with the permissions Android reports as granted (empty when the
 * activity goes away without an answer).
 */
public final class MiniAppRuntimePermissionActivity extends Activity {
    static final String EXTRA_NONCE = "dev.nativekit.isolatedbrowser.runtimePermissionNonce";
    private static final int REQUEST_CODE = 0x4e4b;

    interface Callback { void done(Set<String> granted); }

    private static final class Pending {
        final String[] permissions;
        final Callback callback;
        Pending(String[] permissions, Callback callback) { this.permissions = permissions; this.callback = callback; }
    }

    private static final Map<String, Pending> pending = new ConcurrentHashMap<>();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private String nonce;
    private boolean answered;

    /** Permissions from the list the app does not hold yet. */
    static List<String> missing(Context context, List<String> permissions) {
        List<String> out = new ArrayList<>();
        for (String permission : permissions) {
            if (context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED && !out.contains(permission)) out.add(permission);
        }
        return out;
    }

    /** Requests the missing permissions; the callback gets every permission from the list that is granted afterwards. */
    static void request(Context context, List<String> permissions, Callback callback) {
        List<String> needed = missing(context, permissions);
        if (needed.isEmpty()) { main.post(() -> callback.done(grantedOf(context, permissions))); return; }
        String id = UUID.randomUUID().toString();
        pending.put(id, new Pending(permissions.toArray(new String[0]), callback));
        try {
            Intent intent = new Intent(context, MiniAppRuntimePermissionActivity.class);
            intent.putExtra(EXTRA_NONCE, id);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION);
            context.startActivity(intent);
        } catch (Exception error) {
            Pending lost = pending.remove(id);
            if (lost != null) main.post(() -> lost.callback.done(grantedOf(context, permissions)));
        }
    }

    private static Set<String> grantedOf(Context context, List<String> permissions) {
        Set<String> granted = new HashSet<>();
        for (String permission : permissions) if (context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) granted.add(permission);
        return granted;
    }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) getWindow().setHideOverlayWindows(true);
        nonce = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_NONCE);
        Pending entry = nonce == null ? null : pending.get(nonce);
        if (entry == null) { finish(); return; }
        if (savedInstanceState == null) requestPermissions(entry.permissions, REQUEST_CODE);
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_CODE) return;
        settle();
        finish();
    }

    @Override protected void onDestroy() {
        // Gone without an answer (or after one): report what Android holds now. Never a grant on its own.
        if (!isChangingConfigurations()) settle();
        super.onDestroy();
    }

    private void settle() {
        if (answered || nonce == null) return;
        answered = true;
        Pending entry = pending.remove(nonce);
        if (entry == null) return;
        List<String> list = new ArrayList<>();
        for (String permission : entry.permissions) list.add(permission);
        Set<String> granted = grantedOf(getApplicationContext(), list);
        main.post(() -> entry.callback.done(granted));
    }
}
