package dev.nativekit.isolatedbrowser;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

/**
 * Items 2 and 3 (HOST process).
 *
 * networkInfo: the active network's transport, its downstream bandwidth estimate
 * (NetworkCapabilities.getLinkDownstreamBandwidthKbps, which Android itself documents as a
 * coarse estimate) and the system Data Saver state (ConnectivityManager
 * .getRestrictBackgroundStatus == RESTRICT_BACKGROUND_STATUS_ENABLED). Nothing is invented:
 * a missing value is left out.
 *
 * storagePersist: the per-app "keep my data" flag the user granted through the trusted
 * prompt (navigator.storage.persist), stored in host SharedPreferences.
 */
final class WebNetworkStorage {
    private static final String PREFS = "nativekit.webApi.storagePersist";

    private WebNetworkStorage() {}

    static void networkInfo(Context context, PluginCall call) {
        JSObject out = new JSObject();
        try {
            ConnectivityManager manager = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager == null) { out.put("type", "unknown"); call.resolve(out); return; }
            Network network = manager.getActiveNetwork();
            NetworkCapabilities caps = network == null ? null : manager.getNetworkCapabilities(network);
            String type;
            if (caps == null) type = "none";
            else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) type = "wifi";
            else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) type = "ethernet";
            else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) type = "cellular";
            else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH)) type = "bluetooth";
            else type = "unknown";
            out.put("type", type);
            if (caps != null) {
                int kbps = caps.getLinkDownstreamBandwidthKbps();
                if (kbps > 0) out.put("downlinkKbps", kbps);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                out.put("saveData", manager.getRestrictBackgroundStatus() == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED);
            }
            call.resolve(out);
        } catch (SecurityException error) {
            NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "Network state is not available");
        }
    }

    static void storagePersist(Context context, PluginCall call) {
        String appId = call.getString("appId", "");
        if (appId == null || appId.isEmpty() || appId.length() > 200) { NativeKitWebPlatformPlugin.fail(call, "TYPE", "appId is required"); return; }
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        if (call.getData().has("persist")) {
            Boolean persist = call.getBoolean("persist", false);
            SharedPreferences.Editor editor = prefs.edit();
            if (Boolean.TRUE.equals(persist)) editor.putBoolean(appId, true); else editor.remove(appId);
            editor.apply();
        }
        JSObject out = new JSObject();
        out.put("persisted", prefs.getBoolean(appId, false));
        call.resolve(out);
    }

    /** Is the app's data kept (IsolatedStorageCleanupService / clear flows may consult this). */
    static boolean isPersisted(Context context, String appId) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(appId, false);
    }
}
