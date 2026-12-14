package dev.nativekit.custom;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.UnrecoverableKeyException;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class SecureStore {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "NativeKitSecureStorageKeyV1";
    private static final String PREFS = "nativekit_secure_values";
    private final SharedPreferences preferences;

    SecureStore(Context context) {
        preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) {
            return ((KeyStore.SecretKeyEntry) keyStore.getEntry(KEY_ALIAS, null)).getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
         .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
         .setRandomizedEncryptionRequired(true)
         .build());
        return generator.generateKey();
    }

    /**
     * F15: a lockscreen change can permanently invalidate the KeyStore key.
     * Everything encrypted under it is then undecryptable forever; the old
     * code threw on every get/set from then on. Reset instead: drop the dead
     * key and its ciphertexts so the store works again and the user simply
     * re-enters secrets (they read back as missing, never as garbage).
     */
    private void resetAfterInvalidation() {
        try {
            KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
            keyStore.load(null);
            if (keyStore.containsAlias(KEY_ALIAS)) keyStore.deleteEntry(KEY_ALIAS);
        } catch (Exception ignored) { }
        preferences.edit().clear().commit();
    }

    private static boolean isInvalidation(Throwable error) {
        return error instanceof KeyPermanentlyInvalidatedException
            || error instanceof UnrecoverableKeyException;
    }

    void set(String key, String value) throws Exception {
        try {
            setOnce(key, value);
        } catch (Exception error) {
            if (!isInvalidation(error)) throw error;
            resetAfterInvalidation();
            setOnce(key, value);
        }
    }

    private void setOnce(String key, String value) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
        byte[] ciphertext = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        String encoded = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":" +
            Base64.encodeToString(ciphertext, Base64.NO_WRAP);
        if (!preferences.edit().putString(key, encoded).commit()) throw new IllegalStateException("Secure value could not be persisted");
    }

    String get(String key) throws Exception {
        String encoded = preferences.getString(key, null);
        if (encoded == null) return null;
        String[] parts = encoded.split(":", 2);
        if (parts.length != 2) throw new IllegalStateException("Stored secure value is malformed");
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
            return new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
        } catch (Exception error) {
            if (!isInvalidation(error)) throw error;
            resetAfterInvalidation();
            return null;
        }
    }

    void remove(String key) {
        preferences.edit().remove(key).apply();
    }

    void clear() {
        preferences.edit().clear().apply();
    }
}
