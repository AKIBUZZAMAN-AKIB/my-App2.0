package com.myapp.suite;

import androidx.biometric.BiometricManager;
import androidx.fragment.app.FragmentActivity;

/**
 * A real fingerprint / face check, for one decision at a time.
 *
 * <p>Why this file exists: the policy "Ask + fingerprint" was a promise the app could
 * not keep, because a WebView has no biometric API and the option was offered on every
 * device. {@link #state(FragmentActivity)} now answers from the sensor; the actual
 * prompt runs in the custom-native plugin (per-call, BIOMETRIC_STRONG on API 30+).
 * The old JS-facing confirm interface (caller-written prompt text, one global
 * callback, id ignored) had no caller and was removed in audit batch C3 (F7).
 *
 * <p>Two rules are deliberate:
 * <ul>
 *   <li>a device that cannot check gives a reason, never a silent "yes";</li>
 *   <li>an error or a cancel is a <b>no</b> — the tool must not run unapproved.</li>
 * </ul>
 */
public final class BiometricGate {

    /** The check could not be set up on this device; the caller falls back to "Always ask". */
    public static final int UNAVAILABLE = 0;
    /** A fingerprint or face is enrolled and ready. */
    public static final int READY = 1;
    /** The hardware exists but nothing is enrolled: the user must add one first. */
    public static final int NEEDS_ENROLMENT = 2;

    private BiometricGate() {}

    /** Ask the sensor, not the platform name. */
    public static int state(FragmentActivity activity) {
        if (activity == null) return UNAVAILABLE;
        int allowed = BiometricManager.Authenticators.BIOMETRIC_STRONG
                | BiometricManager.Authenticators.BIOMETRIC_WEAK;
        int can = BiometricManager.from(activity).canAuthenticate(allowed);
        if (can == BiometricManager.BIOMETRIC_SUCCESS) return READY;
        if (can == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED) return NEEDS_ENROLMENT;
        return UNAVAILABLE;
    }

}
