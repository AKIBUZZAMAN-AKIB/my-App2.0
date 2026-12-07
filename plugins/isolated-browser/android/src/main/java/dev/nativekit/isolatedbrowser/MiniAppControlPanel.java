package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.DateFormat;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Native "App info & permissions" bottom sheet for a running mini app.
 *
 * Runs ONLY in the trusted host process, inside MiniAppTrustedUiActivity (like the
 * system permission dialog, which lives in the permission controller and never in
 * the requesting app). It is never instantiated in a mini-app slot process: the
 * slot can only ask the host to open it (MSG_PANEL_OPEN, no payload). It owns no
 * policy state: every value shown comes from the host bridge
 * (bridge/app-browser.ts) through an in-process host channel, and every change is
 * applied by the host through the same setCapabilityDecision / setMethodDecision /
 * setNetworkMode / cleanupApp paths the bridge enforces on each native call. The
 * panel re-renders from the snapshot the host returns, so what the user sees is
 * what the policy store holds.
 */
final class MiniAppControlPanel {

    interface Callback { void done(JSONObject result, String error); }

    interface Host {
        /** Sends a panel action to the host bridge; callback runs on the main thread. */
        void request(String action, JSONObject payload, Callback callback);
        /** Closes the mini app (same path as the toolbar Close button). */
        void closeApp();
        /** The sheet went away (any reason); the trusted host activity finishes with it. */
        default void dismissed() {}
    }

    private static final String[] DECISIONS = { "allow", "ask", "block" };
    private static final String[] DECISION_LABELS = { "Allow", "Ask", "Block" };
    private static final String[] METHOD_DECISIONS = { "inherit", "allow", "ask", "block" };
    private static final String[] METHOD_DECISION_LABELS = { "Default", "Allow", "Ask", "Block" };
    private static final String[] NETWORK_MODES = { "sandboxed", "hosts", "full" };
    private static final String[] NETWORK_LABELS = { "Offline", "Approved sites", "Full internet" };

    private final Activity activity;
    private final BrowserTheme theme;
    private final String fallbackTitle;
    private final Host host;
    private final Set<String> expanded = new HashSet<>();
    private Dialog dialog;
    private LinearLayout body;
    private JSONObject snapshot;
    private boolean busy;

    MiniAppControlPanel(Activity activity, BrowserTheme theme, String fallbackTitle, Host host) {
        this.activity = activity;
        this.theme = theme;
        this.fallbackTitle = fallbackTitle == null ? "Mini app" : fallbackTitle;
        this.host = host;
    }

    boolean isShowing() { return dialog != null && dialog.isShowing(); }

    void dismiss() {
        if (dialog != null) {
            try { dialog.dismiss(); } catch (Exception ignored) {}
        }
        dialog = null;
    }

    void show() {
        if (isShowing() || activity.isFinishing()) return;
        Dialog sheet = new Dialog(activity);
        sheet.requestWindowFeature(Window.FEATURE_NO_TITLE);
        FrameLayout frame = new FrameLayout(activity);
        float radius = dp(28);
        GradientDrawable background = new GradientDrawable();
        background.setColor(theme.chrome);
        background.setCornerRadii(new float[] { radius, radius, radius, radius, 0, 0, 0, 0 });
        frame.setBackground(background);
        frame.setClipToOutline(true);
        // Tapjacking guard (as in the system permission UI): ignore touches while another
        // window, e.g. an overlay, covers the sheet.
        frame.setFilterTouchesWhenObscured(true);

        LinearLayout column = new LinearLayout(activity);
        column.setOrientation(LinearLayout.VERTICAL);
        // Drag handle (Material 3 bottom sheet): 32x4dp, onSurfaceVariant @ 40%.
        View handle = new View(activity);
        handle.setBackground(MiniAppUi.shape(BrowserTheme.alpha(theme.muted, 0x66), dp(2), 0, 0));
        handle.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout.LayoutParams handleParams = new LinearLayout.LayoutParams(dp(32), dp(4));
        handleParams.gravity = Gravity.CENTER_HORIZONTAL;
        handleParams.topMargin = dp(16);
        handleParams.bottomMargin = dp(8);
        column.addView(handle, handleParams);

        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(false);
        body = new LinearLayout(activity);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(16), 0, dp(16), dp(24));
        scroll.addView(body, new ScrollView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        column.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        frame.addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        sheet.setContentView(frame);
        sheet.setCanceledOnTouchOutside(true);

        Window window = sheet.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
            window.setGravity(Gravity.BOTTOM);
            int maxHeight = Math.round(activity.getResources().getDisplayMetrics().heightPixels * 0.88f);
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            window.setDimAmount(0.32f);
            window.setWindowAnimations(android.R.style.Animation_InputMethod);
            scroll.getLayoutParams().height = ViewGroup.LayoutParams.WRAP_CONTENT;
            scroll.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
                if (v.getHeight() > maxHeight) {
                    ViewGroup.LayoutParams p = v.getLayoutParams();
                    p.height = maxHeight;
                    v.setLayoutParams(p);
                }
            });
        }
        sheet.setOnDismissListener(d -> {
            if (dialog == sheet) dialog = null;
            host.dismissed();
        });
        dialog = sheet;
        renderLoading();
        sheet.show();
        refresh();
    }

    private void refresh() {
        host.request("snapshot", new JSONObject(), (result, error) -> {
            if (!isShowing()) return;
            if (error != null) { renderError(error); return; }
            snapshot = result;
            render();
        });
    }

    private static String joinHosts(JSONArray hosts) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < hosts.length() && i < 4; i++) { if (i > 0) out.append(", "); out.append(hosts.optString(i)); }
        if (hosts.length() > 4) out.append(" +").append(hosts.length() - 4);
        return out.toString();
    }

    /**
     * Lets the user type a site list (one per line). Saving sends it to the host; for the
     * "only allow" list it also switches the app to hosts mode so the list takes effect.
     */
    private void editHostList(String action, String title, String help, JSONArray current, String modeAfter) {
        android.widget.EditText input = new android.widget.EditText(activity);
        input.setMinLines(3);
        input.setGravity(Gravity.TOP | Gravity.START);
        input.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("example.com");
        StringBuilder text = new StringBuilder();
        if (current != null) for (int i = 0; i < current.length(); i++) { if (i > 0) text.append('\n'); text.append(current.optString(i)); }
        input.setText(text.toString());
        FrameLayout wrap = new FrameLayout(activity);
        wrap.setPadding(dp(20), dp(8), dp(20), 0);
        wrap.addView(input);
        new AlertDialog.Builder(activity)
            .setTitle(title)
            .setMessage(help)
            .setView(wrap)
            .setNegativeButton("Cancel", null)
            .setNeutralButton("Clear", (d, w) -> sendHostList(action, "", null))
            .setPositiveButton("Save", (d, w) -> sendHostList(action, input.getText().toString(), modeAfter))
            .show();
    }

    private void sendHostList(String action, String raw, String modeAfter) {
        JSONArray hosts = new JSONArray();
        for (String line : raw.split("[\\s,]+")) { String item = line.trim(); if (!item.isEmpty()) hosts.put(item); }
        try {
            JSONObject payload = new JSONObject().put("hosts", hosts);
            // The host saves the list and switches the mode in one step (that restarts the app).
            if (modeAfter != null && hosts.length() > 0) payload.put("mode", modeAfter);
            act(action, payload);
        } catch (org.json.JSONException ignored) { }
    }

    /** Sends a mutating action; the host replies with a fresh snapshot (or closing=true). */
    private void act(String action, JSONObject payload) {
        if (busy) return;
        busy = true;
        host.request(action, payload, (result, error) -> {
            busy = false;
            if (!isShowing()) return;
            if (error != null) {
                Toast.makeText(activity, error, Toast.LENGTH_LONG).show();
                render();
                return;
            }
            if (result != null && result.optBoolean("closing")) { dismiss(); return; }
            if (result != null && result.optJSONObject("snapshot") != null) snapshot = result.optJSONObject("snapshot");
            render();
        });
    }

    // ------------------------------------------------------------------ rendering

    private void renderLoading() {
        body.removeAllViews();
        addHeader(fallbackTitle, "Loading app details…");
        LinearLayout box = new LinearLayout(activity);
        box.setGravity(Gravity.CENTER);
        box.setPadding(0, dp(32), 0, dp(32));
        ProgressBar spinner = new ProgressBar(activity);
        spinner.setIndeterminateTintList(ColorStateList.valueOf(theme.accent));
        spinner.setContentDescription("Loading");
        box.addView(spinner);
        body.addView(box);
    }

    private void renderError(String error) {
        body.removeAllViews();
        addHeader(fallbackTitle, "App details are unavailable");
        TextView text = text(error, 14, theme.error, false);
        text.setPadding(0, dp(16), 0, dp(16));
        body.addView(text);
        TextView retry = MiniAppUi.outlinedButton(activity, theme, "Try again", false);
        retry.setOnClickListener(v -> { renderLoading(); refresh(); });
        body.addView(retry, wrapParams(dp(8)));
        addCloseAppButton();
    }

    private void render() {
        if (snapshot == null || body == null) return;
        body.removeAllViews();
        JSONObject app = snapshot.optJSONObject("app");
        if (app == null) app = new JSONObject();
        String name = app.optString("name", fallbackTitle);
        String version = app.optString("version", "");
        addHeader(name, (version.isEmpty() ? "" : "Version " + version + " · ") + app.optString("id", ""));

        if (!snapshot.optBoolean("enabled", true)) addNotice("This app is disabled by the host. Every native call is blocked.");

        // ---- About
        LinearLayout about = section("About", null);
        infoRow(about, "App ID", app.optString("id"));
        if (!version.isEmpty()) infoRow(about, "Version", version);
        if (!app.optString("description").isEmpty()) infoRow(about, "Description", app.optString("description"));
        infoRow(about, "Integrity", app.optString("integrityShort", app.optString("integrity")));
        infoRow(about, "Package", formatBytes(app.optLong("totalBytes")) + " · " + app.optInt("fileCount") + " files");
        if (!app.optString("installedAt").isEmpty()) infoRow(about, "Installed", formatDate(app.optString("installedAt")));
        if (!app.optString("updatedAt").isEmpty() && !app.optString("updatedAt").equals(app.optString("installedAt"))) infoRow(about, "Updated", formatDate(app.optString("updatedAt")));
        infoRow(about, "Runs in", "isolated".equals(app.optString("renderer")) ? "Separate sandboxed process" : "Sandboxed frame");

        // ---- Permissions
        LinearLayout perms = section("Permissions", "Allow: runs without asking. Ask: you confirm each use. Block: always refused. Changes apply immediately.");
        JSONArray caps = snapshot.optJSONArray("capabilities");
        if (caps != null) {
            for (int i = 0; i < caps.length(); i++) {
                JSONObject cap = caps.optJSONObject(i);
                if (cap != null) capabilityRow(perms, cap, i < caps.length() - 1);
            }
        }

        // ---- Network
        JSONObject net = snapshot.optJSONObject("network");
        if (net == null) net = new JSONObject();
        LinearLayout network = section("Network", "Changing the network mode closes the app; open it again to use the new rule.");
        String mode = net.optString("mode", "full");
        network.addView(segmented(NETWORK_MODES, NETWORK_LABELS, mode, "Network mode", next -> {
            if (next.equals(snapshot.optJSONObject("network") == null ? "" : snapshot.optJSONObject("network").optString("mode"))) return;
            JSONObject payload = new JSONObject();
            put(payload, "mode", next);
            act("setNetworkMode", payload);
        }), fullParams(dp(4)));
        String modeHint = "sandboxed".equals(mode) ? "No internet access. The app can only use its own files."
            : "hosts".equals(mode) ? "Only the approved sites below can be reached."
            : "Any HTTPS site can be reached.";
        if (net.optBoolean("modeFromDefault")) modeHint += " The app did not declare a mode, so the default applies.";
        TextView hint = text(modeHint, 13, theme.muted, false);
        hint.setPadding(0, dp(8), 0, dp(4));
        network.addView(hint);
        JSONArray allowed = net.optJSONArray("allowedHosts");
        if (allowed != null && allowed.length() > 0) infoRow(network, "Approved sites", join(allowed));
        infoRow(network, "Requests seen", String.valueOf(net.optLong("totalRequests")));
        if (net.optLong("proxiedRequests") > 0) infoRow(network, "Fetched by the host proxy", String.valueOf(net.optLong("proxiedRequests")));
        final boolean proxyRead = net.optBoolean("proxyReadAccess", true);
        switchRow(network, "Allow reading data from external sites",
            proxyRead ? "Page script can read responses from any site the app reaches. Turning this off closes the app."
                      : "Page script can read only the app's approved sites and web fonts. Turning this on closes the app.",
            proxyRead, checked -> {
                JSONObject payload = new JSONObject();
                put(payload, "enabled", checked);
                act("setProxyReadAccess", payload);
            });
        JSONArray hosts = net.optJSONArray("hosts");
        if (hosts == null || hosts.length() == 0) {
            TextView none = text("No network traffic recorded yet.", 14, theme.muted, false);
            none.setPadding(0, dp(8), 0, dp(4));
            network.addView(none);
        } else {
            for (int i = 0; i < hosts.length(); i++) {
                JSONObject h = hosts.optJSONObject(i);
                if (h != null) hostRow(network, h);
            }
        }

        // ---- Site restrictions (optional; set by the user, never required from the developer)
        JSONArray allowedList = net.optJSONArray("allowedHosts");
        JSONArray blockedList = net.optJSONArray("blockedHosts");
        LinearLayout sites = section("Site restrictions", "Optional. Apps work like a normal browser unless you restrict them here.");
        infoRow(sites, "Blocked sites", blockedList == null || blockedList.length() == 0 ? "None" : joinHosts(blockedList));
        TextView editBlocked = MiniAppUi.outlinedButton(activity, theme, "Edit blocked sites", false);
        editBlocked.setOnClickListener(v -> editHostList("setBlockedHosts", "Blocked sites",
            "This app can never reach these sites (subdomains included), whatever its network access. One site per line, e.g. ads.example.com",
            blockedList, null));
        sites.addView(editBlocked, wrapParams(dp(8)));
        infoRow(sites, "Only allow", allowedList == null || allowedList.length() == 0 ? "Not set" : joinHosts(allowedList));
        TextView editAllowed = MiniAppUi.outlinedButton(activity, theme, "Limit to specific sites", false);
        editAllowed.setOnClickListener(v -> editHostList("setAllowedHosts", "Only allow these sites",
            "Saving switches network access to \"Allowed hosts\", so the app can reach only these sites. One site per line, e.g. api.example.com or *.example.com",
            allowedList, "hosts"));
        sites.addView(editAllowed, wrapParams(dp(8)));

        // ---- Sandbox mode and permission reset
        final boolean sandbox = snapshot.optBoolean("sandbox");
        LinearLayout safety = section("Safety", null);
        switchRow(safety, "Sandbox mode",
            sandbox ? "On: no internet and the sensitive permissions (camera, microphone, location, contacts, Bluetooth and more) are off. Turning it off restores your earlier choices."
                    : "Run the app with no internet and every sensitive permission off, to try it safely. Changing this closes the app.",
            sandbox, checked -> {
                JSONObject payload = new JSONObject();
                put(payload, "enabled", checked);
                act("setSandbox", payload);
            });
        TextView reset = MiniAppUi.outlinedButton(activity, theme, "Reset all permissions", false);
        reset.setOnClickListener(v -> new AlertDialog.Builder(activity)
            .setTitle("Reset permissions for " + name + "?")
            .setMessage("Everything you allowed goes back to \"Ask\", so the app has to ask again. Blocked permissions stay blocked.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Reset", (d, w) -> act("resetPermissions", new JSONObject()))
            .show());
        safety.addView(reset, wrapParams(dp(8)));

        // ---- Activity
        JSONObject audit = snapshot.optJSONObject("audit");
        if (audit == null) audit = new JSONObject();
        LinearLayout log = section("Recent activity", audit.optInt("total") + " native calls logged");
        JSONArray entries = audit.optJSONArray("entries");
        if (entries == null || entries.length() == 0) {
            log.addView(text("No native API calls yet.", 14, theme.muted, false));
        } else {
            for (int i = 0; i < entries.length(); i++) {
                JSONObject e = entries.optJSONObject(i);
                if (e != null) auditRow(log, e);
            }
            TextView clear = MiniAppUi.outlinedButton(activity, theme, "Clear activity log", false);
            clear.setOnClickListener(v -> act("clearActivity", new JSONObject()));
            log.addView(clear, wrapParams(dp(12)));
        }

        // ---- Storage
        JSONObject storage = snapshot.optJSONObject("storage");
        LinearLayout store = section("Storage", null);
        if (storage == null || !storage.optBoolean("ok", false)) {
            store.addView(text(storage == null ? "Storage usage is unavailable." : storage.optString("error", "Storage usage is unavailable."), 14, theme.muted, false));
        } else {
            if (!storage.optString("warning").isEmpty()) {
                TextView warn = text(storage.optString("warning"), 14, theme.error, false);
                warn.setPadding(dp(12), dp(10), dp(12), dp(10));
                warn.setBackground(MiniAppUi.shape(BrowserTheme.alpha(theme.error, 0x22), dp(12), 0, 0));
                store.addView(warn, fullParams(dp(4)));
            }
            JSONArray summary = storage.optJSONArray("summary");
            if (summary != null) for (int i = 0; i < summary.length(); i++) {
                JSONObject row = summary.optJSONObject(i);
                if (row != null) infoRow(store, row.optString("label"), row.optString("value"));
            }
            JSONArray rows = storage.optJSONArray("rows");
            if (rows != null) for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row != null) infoRow(store, row.optString("label"), row.optString("value"));
            }
        }
        TextView clearCache = MiniAppUi.outlinedButton(activity, theme, "Clear cache", false);
        clearCache.setOnClickListener(v -> new AlertDialog.Builder(activity)
            .setTitle("Clear cache for " + name + "?")
            .setMessage("This deletes downloaded copies of pages, images and other cached files. Saved data is kept. If the app is open, it closes first.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Clear cache", (d, w) -> act("clearCache", new JSONObject()))
            .show());
        store.addView(clearCache, wrapParams(dp(12)));
        TextView clearData = MiniAppUi.outlinedButton(activity, theme, "Clear app data", true);
        clearData.setOnClickListener(v -> new AlertDialog.Builder(activity)
            .setTitle("Clear data for " + name + "?")
            .setMessage("This closes the app and permanently deletes its saved files, preferences, secure storage, databases, cookies and site storage. Permissions and the installed package are kept.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Clear data", (d, w) -> act("clearData", new JSONObject()))
            .show());
        store.addView(clearData, wrapParams(dp(12)));

        addCloseAppButton();
    }

    private void addHeader(String name, String subtitle) {
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(4), 0, dp(12));
        TextView avatar = new TextView(activity);
        String initial = name == null || name.trim().isEmpty() ? "?" : name.trim().substring(0, 1).toUpperCase(Locale.ROOT);
        avatar.setText(initial);
        avatar.setGravity(Gravity.CENTER);
        avatar.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        avatar.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        avatar.setTextColor(theme.onSecondaryContainer);
        avatar.setBackground(MiniAppUi.shape(theme.secondaryContainer, dp(14), 0, 0));
        avatar.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(avatar, new LinearLayout.LayoutParams(dp(48), dp(48)));
        LinearLayout titles = new LinearLayout(activity);
        titles.setOrientation(LinearLayout.VERTICAL);
        titles.setPadding(dp(16), 0, dp(8), 0);
        TextView title = text(name, 22, theme.text, false);
        title.setSingleLine(true);
        title.setEllipsize(TextUtils.TruncateAt.END);
        heading(title);
        titles.addView(title);
        TextView sub = text(subtitle, 13, theme.muted, false);
        sub.setSingleLine(true);
        sub.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        titles.addView(sub);
        row.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        ImageButton close = MiniAppUi.iconButton(activity, theme, R.drawable.nk_ic_close, "Close app info");
        close.setOnClickListener(v -> dismiss());
        row.addView(close, new LinearLayout.LayoutParams(dp(48), dp(48)));
        body.addView(row);
    }

    private void addNotice(String message) {
        TextView notice = text(message, 14, theme.error, false);
        notice.setPadding(dp(16), dp(12), dp(16), dp(12));
        notice.setBackground(MiniAppUi.shape(BrowserTheme.alpha(theme.error, 0x22), dp(12), 0, 0));
        body.addView(notice, fullParams(dp(4)));
    }

    private void addCloseAppButton() {
        TextView stop = MiniAppUi.filledButton(activity, theme, "Close app");
        stop.setOnClickListener(v -> { dismiss(); host.closeApp(); });
        LinearLayout.LayoutParams params = fullParams(dp(24));
        params.height = dp(48);
        body.addView(stop, params);
    }

    private LinearLayout section(String title, String supporting) {
        TextView label = text(title, 14, theme.accent, true);
        heading(label);
        label.setPadding(dp(4), dp(20), dp(4), supporting == null ? dp(8) : dp(2));
        body.addView(label);
        if (supporting != null) {
            TextView sub = text(supporting, 12, theme.muted, false);
            sub.setPadding(dp(4), 0, dp(4), dp(8));
            body.addView(sub);
        }
        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(8), dp(16), dp(12));
        card.setBackground(MiniAppUi.shape(theme.surface, dp(16), 0, 0));
        body.addView(card, fullParams(0));
        return card;
    }

    private void infoRow(LinearLayout parent, String label, String value) {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.VERTICAL);
        row.setPadding(0, dp(8), 0, dp(8));
        row.setMinimumHeight(dp(48));
        row.addView(text(label, 12, theme.muted, false));
        TextView v = text(value == null || value.isEmpty() ? "—" : value, 15, theme.text, false);
        v.setTextIsSelectable(true);
        row.addView(v);
        row.setContentDescription(label + ": " + (value == null ? "" : value));
        parent.addView(row);
    }

    interface OnToggle { void toggle(boolean checked); }

    /** A Material switch row (48dp target); the switch only sends the change, the snapshot redraws it. */
    private void switchRow(LinearLayout parent, String label, String supporting, boolean checked, OnToggle onToggle) {
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(10), 0, dp(10));
        row.setMinimumHeight(dp(56));
        LinearLayout titles = new LinearLayout(activity);
        titles.setOrientation(LinearLayout.VERTICAL);
        titles.addView(text(label, 16, theme.text, false));
        if (supporting != null) titles.addView(text(supporting, 12, theme.muted, false));
        row.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        android.widget.Switch toggle = new android.widget.Switch(activity);
        toggle.setChecked(checked);
        toggle.setThumbTintList(ColorStateList.valueOf(checked ? theme.accent : theme.outline));
        toggle.setTrackTintList(ColorStateList.valueOf(checked ? BrowserTheme.alpha(theme.accent, 0x66) : BrowserTheme.alpha(theme.outline, 0x55)));
        toggle.setContentDescription(label);
        toggle.setOnCheckedChangeListener((button, isChecked) -> {
            if (busy) { button.setChecked(!isChecked); return; }
            onToggle.toggle(isChecked);
        });
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(48));
        sp.leftMargin = dp(12);
        row.addView(toggle, sp);
        row.setOnClickListener(v -> toggle.toggle());
        parent.addView(row);
    }

    /** One host in the network log: request count, when it was last seen, and a block switch. */
    private void hostRow(LinearLayout parent, JSONObject h) {
        String hostName = h.optString("host");
        long count = h.optLong("count");
        StringBuilder detail = new StringBuilder().append(count).append(count == 1 ? " request" : " requests");
        if (h.optLong("proxied") > 0) detail.append(" · ").append(h.optLong("proxied")).append(" via proxy");
        if (!h.optString("lastSeen").isEmpty()) detail.append(" · last ").append(formatDate(h.optString("lastSeen")));
        boolean blocked = h.optBoolean("blocked");
        if (blocked) detail.append(" · blocked");
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(8), 0, dp(8));
        row.setMinimumHeight(dp(48));
        LinearLayout titles = new LinearLayout(activity);
        titles.setOrientation(LinearLayout.VERTICAL);
        TextView title = text(hostName, 15, theme.text, false);
        title.setSingleLine(true);
        title.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        titles.addView(title);
        titles.addView(text(detail.toString(), 12, blocked ? theme.error : theme.muted, false));
        row.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView button = MiniAppUi.outlinedButton(activity, theme, blocked ? "Unblock" : "Block", !blocked);
        button.setContentDescription((blocked ? "Unblock " : "Block ") + hostName);
        button.setOnClickListener(v -> {
            JSONObject payload = new JSONObject();
            put(payload, "host", hostName);
            put(payload, "blocked", !blocked);
            act("setHostBlocked", payload);
        });
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bp.leftMargin = dp(8);
        row.addView(button, bp);
        parent.addView(row);
    }

    private void capabilityRow(LinearLayout parent, JSONObject cap, boolean divider) {
        String id = cap.optString("id");
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.VERTICAL);
        row.setPadding(0, dp(12), 0, dp(12));

        LinearLayout head = new LinearLayout(activity);
        head.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout titles = new LinearLayout(activity);
        titles.setOrientation(LinearLayout.VERTICAL);
        titles.addView(text(cap.optString("label", id), 16, theme.text, false));
        String meta = cap.optString("description");
        String tag = cap.optBoolean("requested") ? "Requested by the app" : "Not requested by the app";
        long calls = cap.optLong("calls");
        if (calls > 0) tag += " · used " + calls + (calls == 1 ? " time" : " times");
        if (!cap.optString("unavailable").isEmpty()) tag += " · " + cap.optString("unavailable");
        titles.addView(text(meta, 13, theme.muted, false));
        titles.addView(text(tag, 12, theme.muted, false));
        head.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        JSONArray methods = cap.optJSONArray("methods");
        if (methods != null && methods.length() > 0) {
            boolean open = expanded.contains(id);
            ImageButton more = MiniAppUi.iconButton(activity, theme, R.drawable.nk_ic_settings,
                (open ? "Hide" : "Show") + " per-call rules for " + cap.optString("label", id));
            if (open) more.setImageTintList(ColorStateList.valueOf(theme.accent));
            more.setOnClickListener(v -> { if (!expanded.remove(id)) expanded.add(id); render(); });
            head.addView(more, new LinearLayout.LayoutParams(dp(48), dp(48)));
        }
        row.addView(head);

        View seg = segmented(DECISIONS, DECISION_LABELS, cap.optString("decision", "block"), cap.optString("label", id) + " permission", next -> {
            JSONObject payload = new JSONObject();
            put(payload, "capability", id);
            put(payload, "decision", next);
            act("setCapability", payload);
        });
        row.addView(seg, fullParams(dp(10)));

        if (methods != null && expanded.contains(id)) {
            boolean capabilityBlocked = "block".equals(cap.optString("decision"));
            if (capabilityBlocked) {
                TextView note = text("Blocked at the permission level: per-call rules cannot override a block.", 12, theme.muted, false);
                note.setPadding(0, dp(10), 0, 0);
                row.addView(note);
            }
            for (int i = 0; i < methods.length(); i++) {
                JSONObject m = methods.optJSONObject(i);
                if (m == null) continue;
                String method = m.optString("method");
                LinearLayout mrow = new LinearLayout(activity);
                mrow.setOrientation(LinearLayout.VERTICAL);
                mrow.setPadding(dp(12), dp(10), 0, 0);
                String effective = m.optString("effective");
                String detail = "Effective: " + capitalize(effective) + (m.optLong("calls") > 0 ? " · " + m.optLong("calls") + " calls" : "");
                TextView mt = text(method, 14, theme.text, false);
                mt.setTypeface(Typeface.MONOSPACE);
                mrow.addView(mt);
                mrow.addView(text(detail, 12, theme.muted, false));
                mrow.addView(segmented(METHOD_DECISIONS, METHOD_DECISION_LABELS, m.optString("decision", "inherit"), method + " rule", next -> {
                    JSONObject payload = new JSONObject();
                    put(payload, "method", method);
                    put(payload, "decision", next);
                    act("setMethod", payload);
                }), fullParams(dp(6)));
                row.addView(mrow);
            }
        }
        parent.addView(row);
        if (divider) {
            View line = new View(activity);
            line.setBackgroundColor(theme.border);
            line.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            parent.addView(line, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1) / 2)));
        }
    }

    private void auditRow(LinearLayout parent, JSONObject e) {
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(8), 0, dp(8));
        row.setMinimumHeight(dp(48));
        LinearLayout titles = new LinearLayout(activity);
        titles.setOrientation(LinearLayout.VERTICAL);
        TextView method = text(e.optString("method"), 14, theme.text, false);
        method.setTypeface(Typeface.MONOSPACE);
        method.setSingleLine(true);
        method.setEllipsize(TextUtils.TruncateAt.END);
        titles.addView(method);
        String when = formatDate(e.optString("timestamp")) + " · " + e.optLong("durationMs") + " ms";
        if (!e.optString("error").isEmpty()) when += " · " + e.optString("error");
        TextView sub = text(when, 12, theme.muted, false);
        sub.setMaxLines(2);
        sub.setEllipsize(TextUtils.TruncateAt.END);
        titles.addView(sub);
        row.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        String outcome = e.optString("outcome");
        boolean ok = "success".equals(outcome);
        TextView chip = text(e.optString("outcomeLabel", capitalize(outcome)), 12, ok ? theme.onSecondaryContainer : theme.error, true);
        chip.setPadding(dp(10), dp(4), dp(10), dp(4));
        chip.setBackground(MiniAppUi.shape(ok ? theme.secondaryContainer : BrowserTheme.alpha(theme.error, 0x22), dp(8), 0, 0));
        LinearLayout.LayoutParams chipParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        chipParams.leftMargin = dp(8);
        row.addView(chip, chipParams);
        row.setContentDescription(e.optString("method") + ", " + chip.getText() + ", " + when);
        parent.addView(row);
    }

    interface OnSelect { void select(String value); }

    /** Material 3 segmented button: outlined, 48dp tall touch targets, selected = secondary container. */
    private View segmented(String[] values, String[] labels, String selected, String groupDescription, OnSelect onSelect) {
        LinearLayout group = new LinearLayout(activity);
        group.setOrientation(LinearLayout.HORIZONTAL);
        float radius = dp(20);
        group.setBackground(MiniAppUi.shape(Color.TRANSPARENT, radius, dp(1), theme.outline));
        group.setPadding(dp(1), dp(1), dp(1), dp(1));
        group.setContentDescription(groupDescription);
        for (int i = 0; i < values.length; i++) {
            final String value = values[i];
            boolean isSelected = value.equals(selected);
            TextView option = new TextView(activity);
            option.setText(isSelected ? "✓ " + labels[i] : labels[i]);
            option.setGravity(Gravity.CENTER);
            option.setSingleLine(true);
            option.setEllipsize(TextUtils.TruncateAt.END);
            option.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            option.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            option.setTextColor(isSelected ? theme.onSecondaryContainer : theme.text);
            float[] radii = new float[8];
            if (i == 0) { radii[0] = radii[1] = radii[6] = radii[7] = radius; }
            if (i == values.length - 1) { radii[2] = radii[3] = radii[4] = radii[5] = radius; }
            GradientDrawable fill = new GradientDrawable();
            fill.setColor(isSelected ? theme.secondaryContainer : Color.TRANSPARENT);
            fill.setCornerRadii(radii);
            GradientDrawable mask = new GradientDrawable();
            mask.setColor(Color.WHITE);
            mask.setCornerRadii(radii);
            option.setBackground(new android.graphics.drawable.RippleDrawable(
                ColorStateList.valueOf(BrowserTheme.alpha(theme.text, theme.dark ? 0x33 : 0x1F)), fill, mask));
            option.setSelected(isSelected);
            option.setClickable(true);
            option.setFocusable(true);
            option.setContentDescription(labels[i] + (isSelected ? ", selected" : "") + ", " + groupDescription);
            option.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public void onInitializeAccessibilityNodeInfo(View host, AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(host, info);
                    info.setClassName(android.widget.RadioButton.class.getName());
                    info.setCheckable(true);
                    info.setChecked(isSelected);
                }
            });
            option.setOnClickListener(v -> { if (!isSelected && !busy) onSelect.select(value); });
            group.addView(option, new LinearLayout.LayoutParams(0, dp(46), 1));
            if (i < values.length - 1) {
                View sep = new View(activity);
                sep.setBackgroundColor(theme.outline);
                group.addView(sep, new LinearLayout.LayoutParams(Math.max(1, dp(1)), ViewGroup.LayoutParams.MATCH_PARENT));
            }
        }
        return group;
    }

    // ------------------------------------------------------------------ helpers

    private TextView text(String value, float sp, int color, boolean medium) {
        TextView view = new TextView(activity);
        view.setText(value == null ? "" : value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        if (medium) view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        view.setLineSpacing(0, 1.1f);
        return view;
    }

    private LinearLayout.LayoutParams fullParams(int top) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = top;
        return params;
    }

    private LinearLayout.LayoutParams wrapParams(int top) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40));
        params.topMargin = top;
        return params;
    }

    private int dp(float value) { return MiniAppUi.dp(activity, value); }

    private static void heading(View view) {
        if (android.os.Build.VERSION.SDK_INT >= 28) view.setAccessibilityHeading(true);
    }

    private static void put(JSONObject object, String key, Object value) {
        try { object.put(key, value); } catch (Exception ignored) {}
    }

    private static String join(JSONArray values) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < values.length(); i++) {
            if (i > 0) out.append(", ");
            out.append(values.optString(i));
        }
        return out.toString();
    }

    private static String capitalize(String value) {
        if (value == null || value.isEmpty()) return "";
        return value.substring(0, 1).toUpperCase(Locale.ROOT) + value.substring(1).replace('_', ' ');
    }

    static String formatBytes(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return String.format(Locale.getDefault(), "%.1f KB", bytes / 1024.0);
        return String.format(Locale.getDefault(), "%.1f MB", bytes / (1024.0 * 1024.0));
    }

    private static String formatDate(String iso) {
        if (iso == null || iso.isEmpty()) return "";
        try {
            java.text.SimpleDateFormat parser = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.ROOT);
            parser.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            java.util.Date date = parser.parse(iso.length() >= 19 ? iso.substring(0, 19) : iso);
            if (date == null) return iso;
            return DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(date);
        } catch (Exception error) {
            return iso;
        }
    }
}
