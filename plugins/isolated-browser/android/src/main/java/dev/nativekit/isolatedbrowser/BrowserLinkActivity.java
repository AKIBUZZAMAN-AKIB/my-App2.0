package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import java.util.UUID;

/**
 * Entry point for "Set as default browser": links from other apps (VIEW
 * http/https) arrive here and open in the isolated browser. http:// links are
 * upgraded to https://, the same as typed addresses. No UI of its own.
 */
public class BrowserLinkActivity extends Activity {
    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        try {
            Uri data = getIntent() == null ? null : getIntent().getData();
            String scheme = data == null || data.getScheme() == null ? "" : data.getScheme().toLowerCase(java.util.Locale.ROOT);
            if (data != null && ("http".equals(scheme) || "https".equals(scheme)) && data.getHost() != null) {
                Uri https = data.buildUpon().scheme("https").build();
                Intent open = new Intent(this, RemoteBrowserActivity.class)
                    .putExtra(RemoteBrowserActivity.EXTRA_SESSION_ID, "link-" + UUID.randomUUID())
                    .putExtra(RemoteBrowserActivity.EXTRA_URL, https.toString())
                    .putExtra(RemoteBrowserActivity.EXTRA_TITLE, "Browser")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(open);
            }
        } catch (Throwable ignored) { /* nothing to open */ }
        finish();
    }
}
