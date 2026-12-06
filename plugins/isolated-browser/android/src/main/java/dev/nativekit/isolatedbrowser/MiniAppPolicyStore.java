package dev.nativekit.isolatedbrowser;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Set;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Native, host-process-only mini-app permission policy store (the policy decision point).
 *
 * <p>Records live in a private SharedPreferences file, each value AES-256-GCM encrypted
 * with a non-exportable Android Keystore key. Host JavaScript has no API that writes a
 * grant here: it can register an app (which only ever produces ask / block), and lower a
 * decision. Raising a decision (block to ask, ask to allow, enabling an app) is applied
 * only after the user confirms it in native trusted UI (MiniAppTrustedUiActivity).
 *
 * <p>Deny by default: no record means every call is blocked, a record that cannot be
 * decrypted is treated as "everything blocked", unrequested capabilities are blocked and
 * requested capabilities start at ask. Nothing starts at allow.
 */
final class MiniAppPolicyStore {
    static final String ALLOW = "allow";
    static final String ASK = "ask";
    static final String BLOCK = "block";
    static final String INHERIT = "inherit";

    private static final String PREFS = "nativekit_miniapp_policy_v1";
    private static final String KEY_ALIAS = "nativekit_miniapp_policy_key_v1";
    private static final String KEY_PREFIX = "app:";
    private static final int GCM_TAG_BITS = 128;
    private static final int GCM_IV_BYTES = 12;
    private static final int MAX_METHOD_OVERRIDES = 512;
    private static final int MAX_DECLARED_KEYS = 64;
    static final int MAX_SHARE_GRANTS = 128;

    private MiniAppPolicyStore() {}

    static boolean isDecision(String value) {
        return ALLOW.equals(value) || ASK.equals(value) || BLOCK.equals(value);
    }

    static int rank(String decision) {
        if (ALLOW.equals(decision)) return 2;
        if (ASK.equals(decision)) return 1;
        return 0;
    }

    static boolean isKnownCapability(String capability) {
        for (String known : MiniAppMethodCapabilities.CAPABILITIES) if (known.equals(capability)) return true;
        return false;
    }

    /** Web-platform permissions (microphone, in-page camera, geolocation, file picker) start at ask, like a browser's prompt state. */
    static boolean isPromptByDefault(String capability) {
        return capability != null && MiniAppMethodCapabilities.PROMPT_BY_DEFAULT.contains(capability);
    }

    /** Returns the stored record, a fail-closed record when it cannot be read, or null when none exists. */
    static synchronized JSONObject get(Context context, String appId) {
        String raw = prefs(context).getString(KEY_PREFIX + appId, null);
        if (raw == null) return null;
        try {
            JSONObject record = new JSONObject(decrypt(raw));
            if (!appId.equals(record.optString("appId"))) return failClosed(appId, "");
            return record;
        } catch (Exception error) {
            return failClosed(appId, "");
        }
    }

    /**
     * Creates the record on first sight, or reconciles it with a new package. Never grants:
     * new records start at ask (requested) / block (unrequested); a changed integrity drops
     * every allow back to ask; a capability the manifest no longer requests becomes block.
     * A legacy (pre-native) JS policy is imported only for its restrictive parts.
     */
    static synchronized JSONObject register(Context context, String appId, String integrity, List<String> requested, JSONObject legacy) throws Exception {
        return register(context, appId, integrity, requested, new ArrayList<>(), legacy);
    }

    /**
     * declaredKeys are the keyed policy keys (identity:&lt;service&gt;, msg:&lt;from&gt;&gt;&lt;to&gt;:&lt;topic&gt;) the
     * package manifest declares. A keyed call whose key is not declared is always blocked,
     * so a package cannot even raise a prompt for a service or route it never declared.
     * Message keys must name this app as the sender.
     */
    static synchronized JSONObject register(Context context, String appId, String integrity, List<String> requested, List<String> declaredKeys, JSONObject legacy) throws Exception {
        List<String> declared = new ArrayList<>();
        for (String key : declaredKeys) {
            if (declared.size() >= MAX_DECLARED_KEYS) break;
            if (!MiniAppPolicyKeys.isKeyed(key) || declared.contains(key)) continue;
            if (key.startsWith("msg:") && !key.startsWith("msg:" + appId + ">")) continue;
            declared.add(key);
        }
        java.util.Collections.sort(declared);
        Set<String> requestedSet = new HashSet<>();
        for (String capability : requested) if (isKnownCapability(capability)) requestedSet.add(capability);
        JSONObject record = get(context, appId);
        if (record == null) {
            record = new JSONObject();
            record.put("version", 1);
            record.put("appId", appId);
            record.put("integrity", integrity);
            record.put("enabled", true);
            JSONObject capabilities = new JSONObject();
            for (String capability : MiniAppMethodCapabilities.CAPABILITIES) capabilities.put(capability, requestedSet.contains(capability) || isPromptByDefault(capability) ? ASK : BLOCK);
            record.put("capabilityDecisions", capabilities);
            record.put("methodDecisions", new JSONObject());
            if (legacy != null) importLegacyRestrictions(record, legacy);
        } else {
            JSONObject capabilities = record.optJSONObject("capabilityDecisions");
            if (capabilities == null) { capabilities = new JSONObject(); record.put("capabilityDecisions", capabilities); }
            JSONObject methods = record.optJSONObject("methodDecisions");
            if (methods == null) { methods = new JSONObject(); record.put("methodDecisions", methods); }
            Set<String> previouslyRequested = stringSet(record.optJSONArray("requested"));
            boolean packageChanged = !integrity.equals(record.optString("integrity"));
            for (String capability : MiniAppMethodCapabilities.CAPABILITIES) {
                if (isPromptByDefault(capability) && !requestedSet.contains(capability)) {
                    // Web-platform permission: keeps the user's own answer; unknown means ask, never allow.
                    String kept = capabilities.optString(capability, "");
                    capabilities.put(capability, isDecision(kept) ? (packageChanged && ALLOW.equals(kept) ? ASK : kept) : ASK);
                    continue;
                }
                String current = capabilities.optString(capability, BLOCK);
                if (!isDecision(current)) current = BLOCK;
                if (!requestedSet.contains(capability)) current = BLOCK;
                else if (!previouslyRequested.contains(capability) && !record.optBoolean("failClosed", false)) current = ASK;
                else if (packageChanged && ALLOW.equals(current)) current = ASK;
                capabilities.put(capability, current);
            }
            if (packageChanged) {
                List<String> drop = new ArrayList<>();
                Iterator<String> keys = methods.keys();
                while (keys.hasNext()) { String key = keys.next(); if (ALLOW.equals(methods.optString(key))) drop.add(key); }
                for (String key : drop) methods.remove(key);
            }
            record.put("integrity", integrity);
        }
        JSONArray requestedJson = new JSONArray();
        for (String capability : MiniAppMethodCapabilities.CAPABILITIES) if (requestedSet.contains(capability)) requestedJson.put(capability);
        record.put("requested", requestedJson);
        JSONObject methodDecisions = record.optJSONObject("methodDecisions");
        if (methodDecisions != null) {
            // A decision for a service or route the package no longer declares is meaningless; drop it.
            List<String> stale = new ArrayList<>();
            Iterator<String> keyIterator = methodDecisions.keys();
            while (keyIterator.hasNext()) { String key = keyIterator.next(); if (MiniAppPolicyKeys.isKeyed(key) && !declared.contains(key)) stale.add(key); }
            for (String key : stale) methodDecisions.remove(key);
        }
        JSONArray declaredJson = new JSONArray();
        for (String key : declared) declaredJson.put(key);
        record.put("declared", declaredJson);
        // Share grants (sread:/swrite:) survive package updates like persisted URI grants, but
        // only for this reader, and they all go when the package stops requesting dataSharing.
        JSONArray grants = new JSONArray();
        if (requestedSet.contains("dataSharing")) {
            List<String> kept = new ArrayList<>();
            for (String key : stringSet(record.optJSONArray("shareGrants"))) {
                if (kept.size() >= MAX_SHARE_GRANTS) break;
                if (appId.equals(MiniAppPolicyKeys.grantReader(key))) kept.add(key);
            }
            java.util.Collections.sort(kept);
            for (String key : kept) grants.put(key);
        }
        record.put("shareGrants", grants);
        save(context, appId, record);
        return record;
    }

    /**
     * Adds share grants for this reader. Only called after the user confirmed the redemption
     * in native trusted UI (NativeKitIsolatedBrowserPlugin.policyAddShareGrant).
     */
    static synchronized JSONObject addShareGrants(Context context, String appId, List<String> keys) throws Exception {
        JSONObject record = get(context, appId);
        if (record == null) throw new IllegalStateException("No native policy exists for this app");
        if (!stringSet(record.optJSONArray("requested")).contains("dataSharing")) throw new IllegalStateException("The app does not request dataSharing");
        Set<String> grants = stringSet(record.optJSONArray("shareGrants"));
        for (String key : keys) {
            if (!appId.equals(MiniAppPolicyKeys.grantReader(key))) throw new IllegalArgumentException("Invalid share grant");
            if (!grants.contains(key) && grants.size() >= MAX_SHARE_GRANTS) throw new IllegalStateException("Too many share grants");
            grants.add(key);
        }
        putSorted(record, "shareGrants", grants);
        save(context, appId, record);
        return record;
    }

    /** Removes share grants (owner revoke, reader release, uninstall). Lowering: no prompt. */
    static synchronized JSONObject removeShareGrants(Context context, String appId, List<String> keys) throws Exception {
        JSONObject record = get(context, appId);
        if (record == null) return null;
        Set<String> grants = stringSet(record.optJSONArray("shareGrants"));
        for (String key : keys) grants.remove(key);
        putSorted(record, "shareGrants", grants);
        save(context, appId, record);
        return record;
    }

    /** True when every key is already granted, so no prompt is needed. */
    static boolean hasShareGrants(JSONObject record, List<String> keys) {
        if (record == null) return false;
        Set<String> grants = stringSet(record.optJSONArray("shareGrants"));
        for (String key : keys) if (!grants.contains(key)) return false;
        return true;
    }

    private static void putSorted(JSONObject record, String field, Set<String> values) throws Exception {
        List<String> sorted = new ArrayList<>(values);
        java.util.Collections.sort(sorted);
        JSONArray array = new JSONArray();
        for (String value : sorted) array.put(value);
        record.put(field, array);
    }

    /** The effective decision for one call. Disabled apps and unknown values are blocked. */
    static String decide(JSONObject record, String method, String capability) {
        if (record == null || !record.optBoolean("enabled", false)) return BLOCK;
        return effectiveIgnoringEnabled(record, method, capability);
    }

    static String effectiveIgnoringEnabled(JSONObject record, String method, String capability) {
        if (method != null && MiniAppPolicyKeys.isStoreGrant(method)) {
            // Key-based shared storage: allowed only for the reader this record belongs to,
            // only while it holds the exact grant, and never while dataSharing is blocked.
            if (!"dataSharing".equals(capability)) return BLOCK;
            if (!record.optString("appId", "").equals(MiniAppPolicyKeys.grantReader(method))) return BLOCK;
            if (!stringSet(record.optJSONArray("shareGrants")).contains(method)) return BLOCK;
            JSONObject capabilities = record.optJSONObject("capabilityDecisions");
            String decision = capabilities == null ? BLOCK : capabilities.optString("dataSharing", BLOCK);
            return !isDecision(decision) || BLOCK.equals(decision) ? BLOCK : ALLOW;
        }
        if (method != null && MiniAppPolicyKeys.isKeyed(method)) {
            if (!stringSet(record.optJSONArray("declared")).contains(method)) return BLOCK;
            if (!capability.equals(MiniAppPolicyKeys.capabilityFor(method))) return BLOCK;
        }
        JSONObject methods = record.optJSONObject("methodDecisions");
        if (method != null && methods != null) {
            String override = methods.optString(method, "");
            if (isDecision(override)) return override;
        }
        JSONObject capabilities = record.optJSONObject("capabilityDecisions");
        String decision = capabilities == null ? BLOCK : capabilities.optString(capability, BLOCK);
        return isDecision(decision) ? decision : BLOCK;
    }

    /** True when applying the change would make any call more permissive than it is now. */
    static boolean isEscalation(JSONObject record, String capability, String method, String decision) {
        if (record == null) return true;
        if (method != null) {
            String methodCapability = capabilityForPolicyMethod(method);
            String before = effectiveIgnoringEnabled(record, method, methodCapability);
            String after;
            if (INHERIT.equals(decision)) {
                JSONObject capabilities = record.optJSONObject("capabilityDecisions");
                after = capabilities == null ? BLOCK : capabilities.optString(methodCapability, BLOCK);
            } else after = decision;
            return rank(after) > rank(before);
        }
        JSONObject capabilities = record.optJSONObject("capabilityDecisions");
        String before = capabilities == null ? BLOCK : capabilities.optString(capability, BLOCK);
        return rank(decision) > rank(before);
    }

    static synchronized JSONObject applyDecision(Context context, String appId, String capability, String method, String decision) throws Exception {
        JSONObject record = get(context, appId);
        if (record == null) throw new IllegalStateException("No native policy exists for this app");
        if (method != null) {
            if (method.isEmpty() || method.length() > MiniAppPolicyKeys.MAX_POLICY_KEY_LENGTH || (method.length() > 200 && !MiniAppPolicyKeys.isKeyed(method))) throw new IllegalArgumentException("Invalid method");
            if (capabilityForPolicyMethod(method) == null) throw new IllegalArgumentException("Unknown method");
            if (MiniAppPolicyKeys.isStoreGrant(method)) throw new IllegalArgumentException("Share grants change only through policyAddShareGrant / policyRemoveShareGrant");
            JSONObject methods = record.optJSONObject("methodDecisions");
            if (methods == null) { methods = new JSONObject(); record.put("methodDecisions", methods); }
            if (INHERIT.equals(decision)) methods.remove(method);
            else if (isDecision(decision)) {
                if (!methods.has(method) && methods.length() >= MAX_METHOD_OVERRIDES) throw new IllegalStateException("Too many method overrides");
                methods.put(method, decision);
            } else throw new IllegalArgumentException("Decision must be inherit, allow, ask, or block");
        } else {
            if (!isKnownCapability(capability)) throw new IllegalArgumentException("Unknown capability");
            if (!isDecision(decision)) throw new IllegalArgumentException("Decision must be allow, ask, or block");
            JSONObject capabilities = record.optJSONObject("capabilityDecisions");
            if (capabilities == null) { capabilities = new JSONObject(); record.put("capabilityDecisions", capabilities); }
            capabilities.put(capability, decision);
        }
        record.remove("failClosed");
        save(context, appId, record);
        return record;
    }

    static synchronized JSONObject setEnabled(Context context, String appId, boolean enabled) throws Exception {
        JSONObject record = get(context, appId);
        if (record == null) throw new IllegalStateException("No native policy exists for this app");
        record.put("enabled", enabled);
        save(context, appId, record);
        return record;
    }

    static synchronized void remove(Context context, String appId) {
        prefs(context).edit().remove(KEY_PREFIX + appId).commit();
    }

    /** Capability for a policy key: a broker method, location.watch / http.stream, or events.&lt;name&gt;. */
    static String capabilityForPolicyMethod(String method) {
        if (method == null) return null;
        String keyed = MiniAppPolicyKeys.capabilityFor(method);
        if (keyed != null) return keyed;
        String capability = MiniAppMethodCapabilities.METHODS.get(method);
        if (capability != null) return capability;
        capability = MiniAppMethodCapabilities.WEB_PERMISSIONS.get(method);
        if (capability != null) return capability;
        if (method.startsWith("events.")) return MiniAppMethodCapabilities.SUBSCRIPTIONS.get(method.substring(7));
        return MiniAppMethodCapabilities.SUBSCRIPTIONS.get(method);
    }

    /** A copy safe to hand to host JS (read-only mirror for the UI). */
    static JSONObject publicView(JSONObject record) throws Exception {
        JSONObject view = new JSONObject();
        view.put("appId", record.optString("appId"));
        view.put("integrity", record.optString("integrity"));
        view.put("enabled", record.optBoolean("enabled", false));
        view.put("capabilityDecisions", new JSONObject(record.optJSONObject("capabilityDecisions") == null ? "{}" : record.optJSONObject("capabilityDecisions").toString()));
        view.put("methodDecisions", new JSONObject(record.optJSONObject("methodDecisions") == null ? "{}" : record.optJSONObject("methodDecisions").toString()));
        view.put("requested", new JSONArray(record.optJSONArray("requested") == null ? "[]" : record.optJSONArray("requested").toString()));
        view.put("declared", new JSONArray(record.optJSONArray("declared") == null ? "[]" : record.optJSONArray("declared").toString()));
        view.put("shareGrants", new JSONArray(record.optJSONArray("shareGrants") == null ? "[]" : record.optJSONArray("shareGrants").toString()));
        view.put("failClosed", record.optBoolean("failClosed", false));
        view.put("source", "native");
        return view;
    }

    private static void importLegacyRestrictions(JSONObject record, JSONObject legacy) throws Exception {
        if (legacy.has("enabled") && !legacy.optBoolean("enabled", true)) record.put("enabled", false);
        JSONObject legacyCapabilities = legacy.optJSONObject("capabilityDecisions");
        JSONObject capabilities = record.getJSONObject("capabilityDecisions");
        if (legacyCapabilities != null) {
            for (String capability : MiniAppMethodCapabilities.CAPABILITIES) {
                if (BLOCK.equals(legacyCapabilities.optString(capability))) capabilities.put(capability, BLOCK);
            }
        }
        JSONObject legacyMethods = legacy.optJSONObject("methodDecisions");
        JSONObject methods = record.getJSONObject("methodDecisions");
        if (legacyMethods != null) {
            Iterator<String> keys = legacyMethods.keys();
            while (keys.hasNext() && methods.length() < MAX_METHOD_OVERRIDES) {
                String key = keys.next();
                if (key.length() <= 200 && capabilityForPolicyMethod(key) != null && BLOCK.equals(legacyMethods.optString(key))) methods.put(key, BLOCK);
            }
        }
    }

    private static JSONObject failClosed(String appId, String integrity) {
        JSONObject record = new JSONObject();
        try {
            record.put("version", 1);
            record.put("appId", appId);
            record.put("integrity", integrity);
            record.put("enabled", true);
            JSONObject capabilities = new JSONObject();
            for (String capability : MiniAppMethodCapabilities.CAPABILITIES) capabilities.put(capability, BLOCK);
            record.put("capabilityDecisions", capabilities);
            record.put("methodDecisions", new JSONObject());
            record.put("requested", new JSONArray());
            record.put("failClosed", true);
        } catch (Exception ignored) { /* JSONObject.put with literal keys cannot fail. */ }
        return record;
    }

    private static Set<String> stringSet(JSONArray array) {
        Set<String> values = new HashSet<>();
        if (array == null) return values;
        for (int i = 0; i < array.length(); i++) values.add(array.optString(i));
        return values;
    }

    private static void save(Context context, String appId, JSONObject record) throws Exception {
        record.put("updatedAt", System.currentTimeMillis());
        if (!prefs(context).edit().putString(KEY_PREFIX + appId, encrypt(record.toString())).commit()) {
            throw new IllegalStateException("The native policy could not be saved");
        }
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static SecretKey key() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        java.security.Key existing = keyStore.getKey(KEY_ALIAS, null);
        if (existing instanceof SecretKey) return (SecretKey) existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }

    private static String encrypt(String plain) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] iv = cipher.getIV();
        byte[] sealed = cipher.doFinal(plain.getBytes(StandardCharsets.UTF_8));
        byte[] out = new byte[iv.length + sealed.length];
        System.arraycopy(iv, 0, out, 0, iv.length);
        System.arraycopy(sealed, 0, out, iv.length, sealed.length);
        return Base64.encodeToString(out, Base64.NO_WRAP);
    }

    private static String decrypt(String encoded) throws Exception {
        byte[] data = Base64.decode(encoded, Base64.NO_WRAP);
        if (data.length <= GCM_IV_BYTES) throw new IllegalStateException("Corrupt policy record");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(GCM_TAG_BITS, Arrays.copyOfRange(data, 0, GCM_IV_BYTES)));
        return new String(cipher.doFinal(data, GCM_IV_BYTES, data.length - GCM_IV_BYTES), StandardCharsets.UTF_8);
    }
}
