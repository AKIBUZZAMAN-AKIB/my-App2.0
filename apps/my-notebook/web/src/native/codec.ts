/*
 * JSON codec for values that the notebook used to keep in IndexedDB via
 * structured clone (Uint8Array / ArrayBuffer / Date). Native storage only
 * holds strings, so binary is tagged and base64 encoded.
 */

const TAG = "__nb$";

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const size = 0x8000;
  for (let i = 0; i < bytes.length; i += size) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + size) as unknown as number[]
    );
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodeValue(value: unknown): string {
  return JSON.stringify(value, function (key, v) {
    const raw = (this as Record<string, unknown>)[key];
    if (raw instanceof Uint8Array)
      return { [TAG]: "u8", d: bytesToBase64(raw) };
    if (raw instanceof ArrayBuffer)
      return { [TAG]: "ab", d: bytesToBase64(new Uint8Array(raw)) };
    if (raw instanceof Date) return { [TAG]: "date", d: raw.toISOString() };
    return v;
  });
}

export function decodeValue<T>(text: string | null | undefined): T | undefined {
  if (text === null || text === undefined) return undefined;
  return JSON.parse(text, (_key, v) => {
    if (v && typeof v === "object" && typeof v[TAG] === "string") {
      if (v[TAG] === "u8") return base64ToBytes(v.d);
      if (v[TAG] === "ab") return base64ToBytes(v.d).buffer;
      if (v[TAG] === "date") return new Date(v.d);
    }
    return v;
  }) as T;
}
