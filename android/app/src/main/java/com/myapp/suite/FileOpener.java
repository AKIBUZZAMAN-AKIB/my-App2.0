package com.myapp.suite;

import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.webkit.MimeTypeMap;

import androidx.core.content.FileProvider;

import java.io.File;

/**
 * Open a file in whatever app the user has for it.
 *
 * <p>Two things make this work and both are easy to get wrong: the Uri must come from
 * a FileProvider (a plain file:// Uri is refused by Android 7+ with
 * FileUriExposedException), and the intent needs FLAG_GRANT_READ_URI_PERMISSION or the
 * other app sees an empty document. The MIME type is resolved from the extension.
 *
 * <p>Only files inside the shareable folders (the same roots file_paths.xml
 * declares) may be handed out. The caller is JS, so the boundary is enforced
 * here on the canonical path — {@code ../}, symlinks and the agent's private
 * files (database, auth-profiles.json in files/agent/) are refused even
 * though the path string may look innocent. The user always picks the
 * receiving app in a chooser that shows the file name.
 */
public final class FileOpener {

    private FileOpener() {}

    /** The folders whose contents may leave the app; keep in sync with file_paths.xml. */
    private static File[] shareableRoots(android.content.Context context) {
        File externalDownloads = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        return new File[] {
            new File(context.getFilesDir(), "agent/workspace"),
            new File(context.getFilesDir(), "downloads"),
            new File(context.getCacheDir(), "nativekit-share"),
            externalDownloads,
        };
    }

    private static boolean isShareable(android.content.Context context, File file) {
        try {
            String path = file.getCanonicalFile().getPath();
            for (File root : shareableRoots(context)) {
                if (root == null) continue;
                String rootPath = root.getCanonicalFile().getPath();
                if (path.equals(rootPath) || path.startsWith(rootPath + File.separator)) return true;
            }
        } catch (Exception e) {
            return false;
        }
        return false;
    }

    /** @return true when a chooser was shown; false when the file or the app is missing. */
    public static boolean open(android.content.Context context, File file) {
        if (context == null || file == null || !file.exists() || !file.isFile()) return false;
        if (!isShareable(context, file)) return false;
        try {
            Uri uri = FileProvider.getUriForFile(
                    context, context.getPackageName() + ".fileprovider", file);
            String name = file.getName();
            int dot = name.lastIndexOf('.');
            String mime = dot > 0
                    ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(
                        name.substring(dot + 1).toLowerCase())
                    : null;
            // Not a wildcard: an unknown type must not widen the chooser to
            // every app that claims */*.
            if (mime == null) mime = "application/octet-stream";
            Intent view = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            Intent chooser = Intent.createChooser(view, name)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            context.startActivity(chooser);
            return true;
        } catch (Exception e) {
            // A missing handler or a path outside file_paths.xml lands here; the caller
            // shows "no app can open this" instead of crashing the chat.
            return false;
        }
    }
}
