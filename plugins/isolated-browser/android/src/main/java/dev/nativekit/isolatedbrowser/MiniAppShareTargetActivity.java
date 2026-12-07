package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

/**
 * Item 16: the exported entry point other Android apps share to (ACTION_SEND /
 * ACTION_SEND_MULTIPLE). It runs in the HOST process, has no UI of its own, copies the share
 * (WebShareTarget.receive) and brings the host app to the front, where host JS asks the user
 * which mini app receives it. Nothing here opens a mini app by itself.
 */
public class MiniAppShareTargetActivity extends Activity {
    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent incoming = getIntent();
        Context app = getApplicationContext();
        if (incoming != null) {
            final Intent copy = new Intent(incoming);
            // The sender's URI grants belong to this activity's intent: read the files now, on a
            // worker thread, while this activity is still alive.
            Thread worker = new Thread(() -> {
                boolean received = false;
                try { received = WebShareTarget.receive(app, copy); } catch (Exception ignored) { }
                if (received) runOnUiThread(this::openHost);
                runOnUiThread(this::finish);
            }, "nativekit-share-target");
            worker.start();
        } else {
            finish();
        }
    }

    private void openHost() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launch == null) return;
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        try { startActivity(launch); } catch (Exception ignored) { }
    }
}
