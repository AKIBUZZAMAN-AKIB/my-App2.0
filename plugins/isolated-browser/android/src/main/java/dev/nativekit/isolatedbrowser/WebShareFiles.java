package dev.nativekit.isolatedbrowser;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Item 1 (HOST process): navigator.share with files. Host JS already checked the file
 * types, count and size; this writes the bytes to cache/nativekit-share/<id>/, shares them
 * through the app's FileProvider with a read-only grant, and reports completed=true only
 * when the user picked a target (EXTRA_CHOSEN_COMPONENT through an IntentSender). The
 * files are deleted after 15 minutes, long enough for the receiving app to read them.
 */
final class WebShareFiles {
    private static final long CLEANUP_MS = 15 * 60 * 1000L;
    private static final Handler main = new Handler(Looper.getMainLooper());

    private WebShareFiles() {}

    static void share(Context context, PluginCall call) {
        File dir = new File(new File(context.getCacheDir(), "nativekit-share"), UUID.randomUUID().toString());
        try {
            JSONArray files = call.getData().optJSONArray("files");
            if (files == null || files.length() == 0 || files.length() > 10) { call.reject("Invalid files", "TYPE"); return; }
            if (!dir.mkdirs()) { call.reject("Unable to prepare the files", "OPERATION"); return; }
            ArrayList<Uri> uris = new ArrayList<>();
            String commonType = null;
            String authority = context.getPackageName() + ".fileprovider";
            for (int i = 0; i < files.length(); i++) {
                JSONObject file = files.getJSONObject(i);
                String name = file.getString("name");
                if (name.contains("/") || name.contains("\\") || name.equals(".") || name.equals("..")) { call.reject("Invalid file name", "TYPE"); return; }
                String type = file.getString("type");
                byte[] bytes = Base64.decode(file.getString("data"), Base64.DEFAULT);
                File target = new File(dir, name);
                if (target.exists()) target = new File(dir, i + "-" + name);
                try (FileOutputStream out = new FileOutputStream(target)) { out.write(bytes); }
                uris.add(FileProvider.getUriForFile(context, authority, target));
                commonType = commonType == null ? type : commonMime(commonType, type);
            }
            Intent send = new Intent(uris.size() == 1 ? Intent.ACTION_SEND : Intent.ACTION_SEND_MULTIPLE);
            send.setType(commonType);
            if (uris.size() == 1) send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
            else send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
            ClipData clip = ClipData.newRawUri("", uris.get(0));
            for (int i = 1; i < uris.size(); i++) clip.addItem(new ClipData.Item(uris.get(i)));
            send.setClipData(clip);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            String title = call.getString("title", "");
            String text = call.getString("text", "");
            String url = call.getString("url", "");
            String body = text.isEmpty() ? url : (url.isEmpty() ? text : text + "\n" + url);
            if (!body.isEmpty()) send.putExtra(Intent.EXTRA_TEXT, body);
            if (!title.isEmpty()) send.putExtra(Intent.EXTRA_SUBJECT, title);

            String action = context.getPackageName() + ".NATIVEKIT_SHARE_CHOSEN." + UUID.randomUUID();
            AtomicBoolean chosen = new AtomicBoolean(false);
            BroadcastReceiver receiver = new BroadcastReceiver() {
                @Override public void onReceive(Context c, Intent intent) { chosen.set(true); }
            };
            Context app = context.getApplicationContext();
            if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(receiver, new IntentFilter(action), Context.RECEIVER_NOT_EXPORTED);
            else app.registerReceiver(receiver, new IntentFilter(action));
            Intent callback = new Intent(action).setPackage(context.getPackageName());
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent pending = PendingIntent.getBroadcast(app, action.hashCode(), callback, flags);
            Intent chooser = Intent.createChooser(send, title.isEmpty() ? null : title, pending.getIntentSender());
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            File cleanup = dir;
            MiniAppActivityResultActivity.launch(context, chooser, (resultCode, data) -> {
                // The chosen-component broadcast can arrive just after the result: give it a moment.
                main.postDelayed(() -> {
                    try { app.unregisterReceiver(receiver); } catch (Exception ignored) {}
                    JSObject result = new JSObject();
                    result.put("completed", chosen.get());
                    call.resolve(result);
                    main.postDelayed(() -> deleteTree(cleanup), CLEANUP_MS);
                }, 300);
            });
        } catch (Exception error) {
            deleteTree(dir);
            call.reject("Unable to share the files", "OPERATION");
        }
    }

    private static String commonMime(String a, String b) {
        if (a.equals(b)) return a;
        String ta = a.substring(0, a.indexOf('/'));
        String tb = b.substring(0, b.indexOf('/'));
        return ta.equals(tb) ? ta + "/*" : "*/*";
    }

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
