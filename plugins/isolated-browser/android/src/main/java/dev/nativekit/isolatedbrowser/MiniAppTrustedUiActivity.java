package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.Window;

import org.json.JSONObject;

/**
 * Trusted consent surface for mini apps. Declared WITHOUT android:process, so it runs
 * in the host process next to the broker and the host bridge, never in a mini-app
 * slot process (the same split as Android's permission controller or iOS's system
 * alert, which the requesting app cannot draw into or answer for).
 *
 * Two modes, both keyed only by a TrustedUiRegistry nonce:
 * - consent: the per-call permission prompt (Allow once / Always allow / Block once /
 *   Always block). The tap goes straight back to the plugin in-process.
 * - panel: the "App info & permissions" sheet (MiniAppControlPanel). Its actions go
 *   to the host bridge through TrustedUiRegistry.PanelBridge, in-process.
 *
 * The intent carries no decision, app id or session id a sender could choose: an
 * unknown or already-claimed nonce finishes the activity immediately.
 */
public final class MiniAppTrustedUiActivity extends Activity {
    static final String EXTRA_NONCE = "dev.nativekit.isolatedbrowser.trustedUiNonce";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private TrustedUiRegistry.Ticket ticket;
    private AlertDialog consentDialog;
    private MiniAppControlPanel panel;
    private Runnable consentTimeout;

    static Intent intent(Context context, String nonce) {
        Intent intent = new Intent(context, MiniAppTrustedUiActivity.class);
        intent.putExtra(EXTRA_NONCE, nonce);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
        return intent;
    }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        // Like the system permission dialog: hide non-system overlays over consent UI
        // (Android 12+) and drop touches that arrive while something covers it.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) window.setHideOverlayWindows(true);
        window.getDecorView().setFilterTouchesWhenObscured(true);
        ticket = savedInstanceState == null ? TrustedUiRegistry.claim(getIntent().getStringExtra(EXTRA_NONCE), this) : null;
        if (ticket == null) { finish(); return; }
        if (TrustedUiRegistry.KIND_CONSENT.equals(ticket.kind)) showConsent();
        else showPanel();
    }

    private void showConsent() {
        String nonce = ticket.nonce;
        boolean web = ticket.method != null && MiniAppMethodCapabilities.WEB_PERMISSIONS.containsKey(ticket.method);
        String title = web ? ticket.title + " wants " + webPermissionLabel(ticket.capability) : ticket.title + " requests native access";
        String message = web
            ? ticket.argumentSummary + "\nPermission: " + ticket.method
                + "\n\nThe page asked for this through a standard web API. Only approve if you trust this installed app."
            : "Capability: " + ticket.capability + "\nMethod: " + ticket.method
            + (ticket.argumentSummary.isEmpty() ? "" : "\nArguments: " + ticket.argumentSummary)
            + "\n\nOnly approve if you trust this installed app and expect this action.";
        String[] actions = web
            ? new String[] { "Allow this time", "Always allow", "Don't allow", "Never allow" }
            : new String[] { "Allow once", "Always allow this method", "Block once", "Always block this method" };
        consentDialog = new AlertDialog.Builder(this)
            .setTitle(title)
            .setMessage(message)
            .setItems(actions, (dialog, which) -> {
                String action = which == 0 ? "allow_once" : which == 1 ? "allow_always" : which == 2 ? "block_once" : "block_always";
                decide(nonce, action);
            })
            .setCancelable(false)
            .create();
        // A prompt that goes away without a tap is a refusal, never a grant.
        consentDialog.setOnDismissListener(dialog -> decide(nonce, "block_once"));
        consentTimeout = () -> decide(nonce, "block_once");
        handler.postDelayed(consentTimeout, Math.max(1_000L, Math.min(120_000L, ticket.timeoutMs)));
        consentDialog.show();
        Window dialogWindow = consentDialog.getWindow();
        if (dialogWindow != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) dialogWindow.setHideOverlayWindows(true);
            dialogWindow.getDecorView().setFilterTouchesWhenObscured(true);
        }
        View list = consentDialog.getListView();
        if (list != null) list.setFilterTouchesWhenObscured(true);
    }

    private static String webPermissionLabel(String capability) {
        if ("microphone".equals(capability)) return "to use your microphone";
        if ("cameraCapture".equals(capability)) return "to use your camera";
        if ("geolocation".equals(capability)) return "to know your location";
        if ("fileChooser".equals(capability)) return "to open the file picker";
        return "a web permission";
    }

    private void decide(String nonce, String action) {
        if (consentTimeout != null) handler.removeCallbacks(consentTimeout);
        consentTimeout = null;
        TrustedUiRegistry.decide(nonce, action);
        if (!isFinishing()) finish();
    }

    private void showPanel() {
        String nonce = ticket.nonce;
        String sessionId = ticket.sessionId;
        String appId = ticket.appId;
        panel = new MiniAppControlPanel(this, BrowserTheme.system(this), ticket.title, new MiniAppControlPanel.Host() {
            @Override public void request(String action, JSONObject payload, MiniAppControlPanel.Callback callback) {
                TrustedUiRegistry.PanelBridge bridge = TrustedUiRegistry.panelBridge();
                if (bridge == null || !TrustedUiRegistry.isLive(nonce)) { callback.done(null, "The app session is not available"); return; }
                bridge.request(sessionId, appId, action, payload == null ? "{}" : payload.toString(), (result, error) ->
                    handler.post(() -> callback.done(result, error)));
            }
            @Override public void closeApp() {
                TrustedUiRegistry.PanelBridge bridge = TrustedUiRegistry.panelBridge();
                if (bridge != null) bridge.closeApp(sessionId);
                TrustedUiRegistry.cancel(nonce, "closed");
            }
            @Override public void dismissed() {
                TrustedUiRegistry.cancel(nonce, "dismissed");
                if (!isFinishing()) finish();
            }
        });
        panel.show();
    }

    @Override protected void onDestroy() {
        if (consentTimeout != null) handler.removeCallbacks(consentTimeout);
        consentTimeout = null;
        if (consentDialog != null) {
            consentDialog.setOnDismissListener(null);
            if (consentDialog.isShowing()) consentDialog.dismiss();
        }
        if (panel != null) panel.dismiss();
        if (ticket != null && !isChangingConfigurations()) {
            if (TrustedUiRegistry.KIND_CONSENT.equals(ticket.kind)) TrustedUiRegistry.decide(ticket.nonce, "block_once");
            else TrustedUiRegistry.cancel(ticket.nonce, "dismissed");
        }
        super.onDestroy();
    }
}
