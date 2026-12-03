/*
 * Drop-in replacement for the "file-saver" package (aliased in
 * vite.config.ts): files are written with NativeKit.filesystem instead of a
 * browser download.
 */
import { saveFileNative } from "./files";

export function saveAs(data: Blob | string, filename?: string) {
  const name = filename || (data instanceof File ? data.name : "download");
  if (typeof data === "string") {
    // A URL: fetch it locally (blob:/data:) and save the bytes.
    fetch(data)
      .then((response) => response.blob())
      .then((blob) => saveFileNative(blob, name))
      .catch((error) => console.error("Could not save file", error));
    return;
  }
  saveFileNative(data, name).catch((error) =>
    console.error("Could not save file", error)
  );
}

const FileSaver = { saveAs };
export default FileSaver;
