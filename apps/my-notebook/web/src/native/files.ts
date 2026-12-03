/*
 * Saving files (exports, backups, attachments, recovery keys) on the device
 * with NativeKit.filesystem, then offering the system share sheet so the user
 * can send or keep the file. Browser downloads (<a download>, service worker
 * streams) do not work inside the Capacitor webview.
 */
import { getNativeKit, isNativeApp } from "./bridge";
import { bytesToBase64 } from "./codec";

const FOLDER = "my-NoteBook";
const DIRECTORY = "Documents";

function cleanName(name: string) {
  return (name || "file").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 180);
}

function browserDownload(blob: Blob, filename: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30 * 1000);
}

async function shareSaved(path: string, filename: string) {
  const nk = getNativeKit();
  try {
    const { uri } = await nk.filesystem.getUri({ path, directory: DIRECTORY });
    if (nk.share?.show) await nk.share.show({ title: filename, url: uri });
  } catch {
    // Saved already; sharing is optional (the user may dismiss the sheet).
  }
}

export async function saveFileNative(
  data: Blob | Uint8Array | string,
  filename: string
) {
  const blob =
    data instanceof Blob ? data : new Blob([data as BlobPart], { type: "application/octet-stream" });
  const nk = getNativeKit();
  if (!nk?.filesystem) return browserDownload(blob, filename);

  const name = cleanName(filename);
  const path = `${FOLDER}/${name}`;
  await nk.filesystem.writeFile({
    path,
    directory: DIRECTORY,
    data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
    recursive: true
  });
  await shareSaved(path, name);
}

/** Streams into Documents/my-NoteBook/<filename>, chunk by chunk. */
export function createNativeWriteStream(
  filename: string,
  opts: { signal?: AbortSignal } = {}
): WritableStream<Uint8Array> {
  const nk = getNativeKit();
  if (!nk?.filesystem || !isNativeApp()) {
    let chunks: Uint8Array[] = [];
    return new WritableStream<Uint8Array>({
      write(chunk) {
        if (!opts.signal?.aborted) chunks.push(chunk);
      },
      close() {
        if (opts.signal?.aborted) return;
        browserDownload(new Blob(chunks as BlobPart[]), filename);
        chunks = [];
      },
      abort() {
        chunks = [];
      }
    });
  }

  const name = cleanName(filename);
  const path = `${FOLDER}/${name}`;
  let started = false;
  let pending: Uint8Array[] = [];
  let pendingSize = 0;
  const FLUSH_AT = 1024 * 1024;

  async function flush() {
    if (!pending.length && started) return;
    const size = pending.reduce((n, c) => n + c.length, 0);
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of pending) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    pending = [];
    pendingSize = 0;
    const data = bytesToBase64(merged);
    if (!started) {
      started = true;
      await nk.filesystem.writeFile({
        path,
        directory: DIRECTORY,
        data,
        recursive: true
      });
    } else {
      await nk.filesystem.appendFile({ path, directory: DIRECTORY, data });
    }
  }

  return new WritableStream<Uint8Array>({
    async write(chunk) {
      if (opts.signal?.aborted) return;
      if (!(chunk instanceof Uint8Array))
        throw new TypeError("Can only write Uint8Arrays");
      pending.push(chunk);
      pendingSize += chunk.length;
      if (pendingSize >= FLUSH_AT) await flush();
    },
    async close() {
      if (opts.signal?.aborted) return;
      await flush();
      await shareSaved(path, name);
    },
    async abort() {
      pending = [];
      if (started)
        await nk.filesystem
          .deleteFile({ path, directory: DIRECTORY })
          .catch(() => undefined);
    }
  });
}
