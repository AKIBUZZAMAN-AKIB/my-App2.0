package dev.nativekit.isolatedbrowser;

import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.ContactsContract;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import java.util.LinkedHashSet;
import java.util.Set;

/**
 * Item 11 (clipboard read) and item 12 (Contact Picker) in the host process.
 * The clipboard is read through ClipboardManager (same UID as the focused slot window, so
 * Android 10+ allows it). The contact picker is ACTION_PICK on ContactsContract.Contacts; only
 * the picked contact is read through the URI grant the picker hands back (no READ_CONTACTS).
 */
final class WebPickers {
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final int MAX_CLIP_CHARS = 1_000_000;
    private static final int MAX_VALUES = 20;
    private static boolean contactPickerOpen;

    private WebPickers() {}

    static void clipboardRead(Context context, PluginCall call) {
        MAIN.post(() -> {
            try {
                ClipboardManager manager = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
                JSObject out = new JSObject();
                if (manager == null || !manager.hasPrimaryClip()) { call.resolve(out); return; }
                ClipData clip = manager.getPrimaryClip();
                if (clip == null || clip.getItemCount() == 0) { call.resolve(out); return; }
                ClipData.Item item = clip.getItemAt(0);
                ClipDescription description = clip.getDescription();
                String html = item.getHtmlText();
                CharSequence text = item.getText();
                if (text == null && html == null) text = item.coerceToText(context);
                if (text != null) out.put("text", clamp(text.toString()));
                if (html != null && description != null && description.hasMimeType(ClipDescription.MIMETYPE_TEXT_HTML)) out.put("html", clamp(html));
                call.resolve(out);
            } catch (SecurityException error) {
                NativeKitWebPlatformPlugin.fail(call, "NOT_ALLOWED", "The clipboard can only be read while the app is focused");
            } catch (Throwable error) {
                NativeKitWebPlatformPlugin.fail(call, "OPERATION", "Clipboard read failed");
            }
        });
    }

    private static String clamp(String value) { return value.length() > MAX_CLIP_CHARS ? value.substring(0, MAX_CLIP_CHARS) : value; }

    static void contactsSelect(Context context, PluginCall call) {
        JSArray requested = call.getArray("properties", new JSArray());
        Set<String> properties = new LinkedHashSet<>();
        for (int i = 0; i < requested.length(); i++) properties.add(requested.optString(i, ""));
        MAIN.post(() -> {
            if (contactPickerOpen) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "A contact picker is already open"); return; }
            contactPickerOpen = true;
            Intent intent = new Intent(Intent.ACTION_PICK, ContactsContract.Contacts.CONTENT_URI);
            try {
                MiniAppActivityResultActivity.launch(context, intent, (resultCode, data) -> {
                    contactPickerOpen = false;
                    JSObject out = new JSObject();
                    JSArray contacts = new JSArray();
                    out.put("contacts", contacts);
                    Uri uri = data == null ? null : data.getData();
                    if (resultCode != android.app.Activity.RESULT_OK || uri == null) { call.resolve(out); return; }
                    new Thread(() -> {
                        try { contacts.put(readContact(context.getContentResolver(), uri, properties)); call.resolve(out); }
                        catch (SecurityException error) { NativeKitWebPlatformPlugin.fail(call, "NOT_ALLOWED", "The picked contact could not be read"); }
                        catch (Throwable error) { NativeKitWebPlatformPlugin.fail(call, "OPERATION", "The picked contact could not be read"); }
                    }, "nk-contact-read").start();
                });
            } catch (Throwable error) {
                contactPickerOpen = false;
                NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "No contact picker on this device");
            }
        });
    }

    private static JSObject readContact(ContentResolver resolver, Uri contactUri, Set<String> properties) {
        JSObject contact = new JSObject();
        String contactId = null;
        String displayName = null;
        try (Cursor cursor = resolver.query(contactUri, new String[] { ContactsContract.Contacts._ID, ContactsContract.Contacts.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) { contactId = cursor.getString(0); displayName = cursor.getString(1); }
        }
        JSArray names = new JSArray();
        JSArray emails = new JSArray();
        JSArray tels = new JSArray();
        JSArray addresses = new JSArray();
        if (properties.contains("name") && displayName != null) names.put(displayName);
        // Detail rows of the picked contact, read through the same grant (Contacts entity sub-directory).
        Uri entities = Uri.withAppendedPath(contactUri, ContactsContract.Contacts.Entity.CONTENT_DIRECTORY);
        String[] projection = { ContactsContract.Contacts.Entity.MIMETYPE, ContactsContract.Contacts.Entity.DATA1, ContactsContract.Contacts.Entity.DATA4, ContactsContract.Contacts.Entity.DATA7, ContactsContract.Contacts.Entity.DATA8, ContactsContract.Contacts.Entity.DATA9, ContactsContract.Contacts.Entity.DATA10 };
        try (Cursor cursor = resolver.query(entities, projection, null, null, null)) {
            while (cursor != null && cursor.moveToNext()) {
                String mime = cursor.getString(0);
                String data1 = cursor.getString(1);
                if (mime == null || data1 == null) continue;
                if (properties.contains("email") && mime.equals(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE)) addUnique(emails, data1);
                else if (properties.contains("tel") && mime.equals(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE)) addUnique(tels, data1);
                else if (properties.contains("address") && mime.equals(ContactsContract.CommonDataKinds.StructuredPostal.CONTENT_ITEM_TYPE) && addresses.length() < MAX_VALUES) {
                    JSObject address = new JSObject();
                    address.put("formatted", data1);
                    String street = cursor.getString(2);
                    address.put("addressLine", street == null ? new JSArray() : JSArray.from(street.split("\n")));
                    address.put("city", nonNull(cursor.getString(3)));
                    address.put("region", nonNull(cursor.getString(4)));
                    address.put("postalCode", nonNull(cursor.getString(5)));
                    address.put("country", nonNull(cursor.getString(6)));
                    addresses.put(address);
                }
            }
        } catch (Throwable ignored) {
            // Some providers do not expose the entity directory through the pick grant: return what we have.
        }
        if (properties.contains("name")) contact.put("name", names);
        if (properties.contains("email")) contact.put("email", emails);
        if (properties.contains("tel")) contact.put("tel", tels);
        if (properties.contains("address")) contact.put("address", addresses);
        return contact;
    }

    private static String nonNull(String value) { return value == null ? "" : value; }

    private static void addUnique(JSArray list, String value) {
        if (list.length() >= MAX_VALUES) return;
        for (int i = 0; i < list.length(); i++) if (value.equals(list.optString(i))) return;
        list.put(value);
    }
}
