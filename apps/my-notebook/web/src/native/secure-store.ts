/*
 * Secrets (the database encryption key) in NativeKit.secureStorage, which is
 * backed by the Android Keystore / iOS Keychain.
 */
import { getNativeKit } from "./bridge";
import { base64ToBytes, bytesToBase64 } from "./codec";

export const NATIVE_KEY_MARKER = "nb-native-secure-storage";
const PREFIX = "my-notebook.";

export function canUseNativeSecrets() {
  return !!getNativeKit()?.secureStorage;
}

export async function writeNativeSecret(name: string, value: Uint8Array) {
  await getNativeKit().secureStorage.set(PREFIX + name, bytesToBase64(value));
}

export async function readNativeSecret(
  name: string
): Promise<Uint8Array | undefined> {
  const value = await getNativeKit()?.secureStorage.get(PREFIX + name);
  return typeof value === "string" && value ? base64ToBytes(value) : undefined;
}

export async function removeNativeSecret(name: string) {
  if (!canUseNativeSecrets()) return;
  await getNativeKit()
    .secureStorage.remove(PREFIX + name)
    .catch(() => undefined);
}
