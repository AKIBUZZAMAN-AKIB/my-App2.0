package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.nfc.NdefMessage;
import android.nfc.NdefRecord;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.nfc.tech.Ndef;
import android.nfc.tech.NdefFormatable;
import android.os.Bundle;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * Item 18: Web NFC in the slot process. Reader mode needs the resumed foreground activity, so
 * it lives next to the slot window: on while a scan is active or a write / makeReadOnly waits
 * for a tag, off when the window pauses (turned back on when it resumes).
 * Readings go to the host as slot events `nfc.reading` / `nfc.readingerror`.
 */
final class WebNfc {
    private static final int MAX_RECORDS = 32;

    private final Activity activity;
    private final MiniAppSlotControls.EventSink events;
    // Read on the NFC reader thread (onTagDiscovered) and written on the UI thread: volatile.
    private volatile boolean scanning;
    private volatile boolean resumed = true;
    private volatile boolean readerOn;
    private volatile Pending pending;

    private static final class Pending {
        final String action; final JSONObject args; final MiniAppSlotControls.Result result;
        Pending(String action, JSONObject args, MiniAppSlotControls.Result result) { this.action = action; this.args = args; this.result = result; }
    }

    WebNfc(Activity activity, MiniAppSlotControls.EventSink events) {
        this.activity = activity;
        this.events = events;
    }

    private NfcAdapter adapter() { return NfcAdapter.getDefaultAdapter(activity); }

    void handle(String action, JSONObject args, MiniAppSlotControls.Result result) throws Exception {
        NfcAdapter adapter = adapter();
        if (action.equals("nfc.scanStop")) { scanning = false; update(); result.ok(new JSONObject()); return; }
        if (action.equals("nfc.cancel")) {
            Pending previous = pending;
            pending = null;
            if (previous != null) previous.result.error("ABORTED");
            update();
            result.ok(new JSONObject());
            return;
        }
        if (adapter == null) { result.error("NOT_SUPPORTED"); return; }
        if (!adapter.isEnabled()) { result.error("NOT_READABLE"); return; }
        switch (action) {
            case "nfc.scanStart":
                scanning = true;
                update();
                result.ok(new JSONObject());
                return;
            case "nfc.write":
            case "nfc.makeReadOnly": {
                if (action.equals("nfc.write")) {
                    try { buildMessage(args.optJSONArray("records")); }
                    catch (CodedException error) { result.error(error.code); return; }
                }
                Pending previous = pending;
                pending = new Pending(action, args, result);
                if (previous != null) previous.result.error("ABORTED");
                update();
                return;
            }
            default:
                result.error("NOT_SUPPORTED");
        }
    }

    void onResumed(boolean value) {
        resumed = value;
        update();
    }

    void release() {
        scanning = false;
        Pending previous = pending;
        pending = null;
        if (previous != null) previous.result.error("ABORTED");
        update();
    }

    private void update() {
        NfcAdapter adapter = adapter();
        if (adapter == null) return;
        boolean want = resumed && (scanning || pending != null) && !activity.isFinishing();
        try {
            if (want && !readerOn) {
                Bundle extras = new Bundle();
                extras.putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 250);
                int flags = NfcAdapter.FLAG_READER_NFC_A | NfcAdapter.FLAG_READER_NFC_B | NfcAdapter.FLAG_READER_NFC_F | NfcAdapter.FLAG_READER_NFC_V | NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS;
                adapter.enableReaderMode(activity, this::onTag, flags, extras);
                readerOn = true;
            } else if (!want && readerOn) {
                adapter.disableReaderMode(activity);
                readerOn = false;
            }
        } catch (Throwable ignored) {
            readerOn = false;
        }
    }

    /** Reader-mode callback (binder thread). */
    private void onTag(Tag tag) {
        Pending job;
        synchronized (this) { job = pending; }
        String serial = serialOf(tag.getId());
        if (job != null) {
            String code = null;
            try {
                if (job.action.equals("nfc.write")) write(tag, buildMessage(job.args.optJSONArray("records")), job.args.optBoolean("overwrite", true));
                else makeReadOnly(tag);
            } catch (CodedException error) { code = error.code; }
            catch (Throwable error) { code = "NETWORK"; }
            final String failure = code;
            activity.runOnUiThread(() -> {
                if (pending != job) return;
                pending = null;
                update();
                if (failure != null) job.result.error(failure);
                else { try { job.result.ok(new JSONObject().put("serialNumber", serial)); } catch (Exception ignored) { job.result.ok(new JSONObject()); } }
            });
            return;
        }
        if (!scanning) return;
        try {
            Ndef ndef = Ndef.get(tag);
            JSONArray records = new JSONArray();
            if (ndef != null) {
                NdefMessage message = ndef.getCachedNdefMessage();
                if (message == null) {
                    try { ndef.connect(); message = ndef.getNdefMessage(); } finally { try { ndef.close(); } catch (Throwable ignored) {} }
                }
                if (message != null) for (NdefRecord record : message.getRecords()) { if (records.length() < MAX_RECORDS) records.put(recordJson(record)); }
            } else if (NdefFormatable.get(tag) == null) {
                events.emit("nfc.readingerror", new JSONObject().put("serialNumber", serial));
                return;
            }
            events.emit("nfc.reading", new JSONObject().put("serialNumber", serial).put("records", records));
        } catch (Throwable error) {
            try { events.emit("nfc.readingerror", new JSONObject().put("serialNumber", serial)); } catch (Throwable ignored) {}
        }
    }

    private static final class CodedException extends Exception {
        final String code;
        CodedException(String code) { super(code); this.code = code; }
    }

    private static void write(Tag tag, NdefMessage message, boolean overwrite) throws Exception {
        Ndef ndef = Ndef.get(tag);
        if (ndef != null) {
            try {
                ndef.connect();
                if (!ndef.isWritable()) throw new CodedException("NOT_ALLOWED");
                if (!overwrite) {
                    NdefMessage existing = ndef.getNdefMessage();
                    if (existing != null && !isEmpty(existing)) throw new CodedException("NOT_ALLOWED");
                }
                if (message.toByteArray().length > ndef.getMaxSize()) throw new CodedException("NETWORK");
                ndef.writeNdefMessage(message);
            } finally { try { ndef.close(); } catch (Throwable ignored) {} }
            return;
        }
        NdefFormatable formatable = NdefFormatable.get(tag);
        if (formatable == null) throw new CodedException("NOT_SUPPORTED");
        try { formatable.connect(); formatable.format(message); }
        finally { try { formatable.close(); } catch (Throwable ignored) {} }
    }

    private static void makeReadOnly(Tag tag) throws Exception {
        Ndef ndef = Ndef.get(tag);
        if (ndef == null) throw new CodedException("NOT_SUPPORTED");
        try {
            ndef.connect();
            if (!ndef.canMakeReadOnly() || !ndef.makeReadOnly()) throw new CodedException("NETWORK");
        } finally { try { ndef.close(); } catch (Throwable ignored) {} }
    }

    private static boolean isEmpty(NdefMessage message) {
        for (NdefRecord record : message.getRecords()) if (record.getTnf() != NdefRecord.TNF_EMPTY) return false;
        return true;
    }

    private static String serialOf(byte[] id) {
        if (id == null) return "";
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < id.length; i++) { if (i > 0) out.append(':'); out.append(String.format("%02x", id[i] & 0xff)); }
        return out.toString();
    }

    private static String b64(byte[] bytes) { return Base64.encodeToString(bytes == null ? new byte[0] : bytes, Base64.NO_WRAP); }

    private static JSONObject recordJson(NdefRecord record) throws Exception {
        JSONObject out = new JSONObject();
        byte[] type = record.getType();
        byte[] payload = record.getPayload();
        String typeText = new String(type == null ? new byte[0] : type, StandardCharsets.UTF_8);
        if (record.getId() != null && record.getId().length > 0) out.put("id", new String(record.getId(), StandardCharsets.UTF_8));
        switch (record.getTnf()) {
            case NdefRecord.TNF_EMPTY:
                out.put("recordType", "empty");
                break;
            case NdefRecord.TNF_WELL_KNOWN:
                if (Arrays.equals(type, NdefRecord.RTD_TEXT) && payload.length > 0) {
                    int status = payload[0] & 0xff;
                    int langLength = Math.min(status & 0x3f, payload.length - 1);
                    out.put("recordType", "text");
                    out.put("encoding", (status & 0x80) != 0 ? "utf-16" : "utf-8");
                    out.put("lang", new String(payload, 1, langLength, StandardCharsets.US_ASCII));
                    out.put("data", b64(Arrays.copyOfRange(payload, 1 + langLength, payload.length)));
                } else if (Arrays.equals(type, NdefRecord.RTD_URI)) {
                    android.net.Uri uri = record.toUri();
                    out.put("recordType", "url");
                    out.put("data", b64((uri == null ? "" : uri.toString()).getBytes(StandardCharsets.UTF_8)));
                } else if (Arrays.equals(type, NdefRecord.RTD_SMART_POSTER)) {
                    out.put("recordType", "smart-poster");
                    out.put("data", b64(payload));
                } else {
                    out.put("recordType", ":" + typeText);
                    out.put("data", b64(payload));
                }
                break;
            case NdefRecord.TNF_ABSOLUTE_URI:
                out.put("recordType", "absolute-url");
                out.put("data", b64(type));
                break;
            case NdefRecord.TNF_MIME_MEDIA:
                out.put("recordType", "mime");
                out.put("mediaType", typeText);
                out.put("data", b64(payload));
                break;
            case NdefRecord.TNF_EXTERNAL_TYPE:
                out.put("recordType", typeText);
                out.put("data", b64(payload));
                break;
            default:
                out.put("recordType", "unknown");
                out.put("data", b64(payload));
        }
        return out;
    }

    /** Builds the NDEF message host JS already validated (records: [{ recordType, mediaType, id, data, encoding, lang }]). */
    static NdefMessage buildMessage(JSONArray records) throws Exception {
        if (records == null || records.length() == 0 || records.length() > MAX_RECORDS) throw new CodedException("TYPE");
        NdefRecord[] out = new NdefRecord[records.length()];
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            String recordType = record.optString("recordType", "");
            byte[] data = Base64.decode(record.optString("data", ""), Base64.DEFAULT);
            byte[] id = record.has("id") ? record.optString("id", "").getBytes(StandardCharsets.UTF_8) : new byte[0];
            switch (recordType) {
                case "empty":
                    out[i] = new NdefRecord(NdefRecord.TNF_EMPTY, null, null, null);
                    break;
                case "text": {
                    byte[] lang = record.optString("lang", "en").getBytes(StandardCharsets.US_ASCII);
                    boolean utf16 = record.optString("encoding", "utf-8").startsWith("utf-16");
                    byte[] payload = new byte[1 + lang.length + data.length];
                    payload[0] = (byte) ((utf16 ? 0x80 : 0) | (lang.length & 0x3f));
                    System.arraycopy(lang, 0, payload, 1, lang.length);
                    System.arraycopy(data, 0, payload, 1 + lang.length, data.length);
                    out[i] = new NdefRecord(NdefRecord.TNF_WELL_KNOWN, NdefRecord.RTD_TEXT, id, payload);
                    break;
                }
                case "url": {
                    NdefRecord uri = NdefRecord.createUri(new String(data, StandardCharsets.UTF_8));
                    out[i] = new NdefRecord(uri.getTnf(), uri.getType(), id, uri.getPayload());
                    break;
                }
                case "absolute-url":
                    out[i] = new NdefRecord(NdefRecord.TNF_ABSOLUTE_URI, data, id, new byte[0]);
                    break;
                case "mime":
                    out[i] = new NdefRecord(NdefRecord.TNF_MIME_MEDIA, record.optString("mediaType", "application/octet-stream").getBytes(StandardCharsets.US_ASCII), id, data);
                    break;
                case "unknown":
                    out[i] = new NdefRecord(NdefRecord.TNF_UNKNOWN, null, id, data);
                    break;
                default:
                    if (recordType.startsWith(":")) out[i] = new NdefRecord(NdefRecord.TNF_WELL_KNOWN, recordType.substring(1).getBytes(StandardCharsets.UTF_8), id, data);
                    else if (recordType.contains(":")) out[i] = new NdefRecord(NdefRecord.TNF_EXTERNAL_TYPE, recordType.getBytes(StandardCharsets.UTF_8), id, data);
                    else throw new CodedException("TYPE");
            }
        }
        return new NdefMessage(out);
    }
}
