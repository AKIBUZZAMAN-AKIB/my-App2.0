/*
 * Attachment storage on the device's file system (NativeKit.filesystem ->
 * Capacitor Filesystem, app private Data directory). Replaces the OPFS /
 * CacheStorage / IndexedDB stores the web build used.
 *
 * Layout (Data/my-notebook/files):
 *   chunks/<chunkName>          base64 encoded encrypted chunk
 *   meta/<filename>.json        file metadata
 */
import type { IFileStorage, File } from "@notesnook/streamable-fs";
import { getNativeKit, waitForNativeKit } from "./bridge";
import { base64ToBytes, bytesToBase64 } from "./codec";

const DIRECTORY = "Data";

function safe(name: string) {
  return encodeURIComponent(name).replace(/\*/g, "%2A");
}

function unsafe(name: string) {
  return decodeURIComponent(name);
}

async function fs() {
  const nk = getNativeKit() || (await waitForNativeKit());
  if (!nk?.filesystem) throw new Error("Native file system is not available.");
  return nk.filesystem;
}

async function list(path: string): Promise<string[]> {
  try {
    const { files } = await (await fs()).readdir({ path, directory: DIRECTORY });
    return (files as Array<string | { name: string }>).map((file) =>
      typeof file === "string" ? file : file.name
    );
  } catch {
    return [];
  }
}

export class NativeFileStore implements IFileStorage {
  private readonly chunks: string;
  private readonly meta: string;

  constructor(root = "my-notebook/files") {
    this.chunks = `${root}/chunks`;
    this.meta = `${root}/meta`;
  }

  async clear(): Promise<void> {
    const filesystem = await fs();
    for (const path of [this.chunks, this.meta]) {
      await filesystem
        .rmdir({ path, directory: DIRECTORY, recursive: true })
        .catch(() => undefined);
    }
  }

  async setMetadata(filename: string, metadata: File): Promise<void> {
    await (
      await fs()
    ).writeFile({
      path: `${this.meta}/${safe(filename)}.json`,
      directory: DIRECTORY,
      data: JSON.stringify(metadata),
      encoding: "utf8",
      recursive: true
    });
  }

  async getMetadata(filename: string): Promise<File | undefined> {
    try {
      const { data } = await (
        await fs()
      ).readFile({
        path: `${this.meta}/${safe(filename)}.json`,
        directory: DIRECTORY,
        encoding: "utf8"
      });
      return JSON.parse(String(data));
    } catch {
      return undefined;
    }
  }

  async deleteMetadata(filename: string): Promise<void> {
    await (
      await fs()
    )
      .deleteFile({
        path: `${this.meta}/${safe(filename)}.json`,
        directory: DIRECTORY
      })
      .catch(() => undefined);
  }

  async writeChunk(chunkName: string, data: Uint8Array): Promise<void> {
    await (
      await fs()
    ).writeFile({
      path: `${this.chunks}/${safe(chunkName)}`,
      directory: DIRECTORY,
      data: bytesToBase64(data),
      recursive: true
    });
  }

  async deleteChunk(chunkName: string): Promise<void> {
    await (
      await fs()
    )
      .deleteFile({
        path: `${this.chunks}/${safe(chunkName)}`,
        directory: DIRECTORY
      })
      .catch(() => undefined);
  }

  async readChunk(chunkName: string): Promise<Uint8Array | undefined> {
    try {
      const { data } = await (
        await fs()
      ).readFile({
        path: `${this.chunks}/${safe(chunkName)}`,
        directory: DIRECTORY
      });
      if (typeof data === "string") return base64ToBytes(data);
      if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
      return undefined;
    } catch {
      return undefined;
    }
  }

  async chunkSize(chunkName: string): Promise<number> {
    try {
      const { size } = await (
        await fs()
      ).stat({
        path: `${this.chunks}/${safe(chunkName)}`,
        directory: DIRECTORY
      });
      // stored as base64 text: 4 chars per 3 bytes
      return Math.floor((Number(size) * 3) / 4);
    } catch {
      return 0;
    }
  }

  async listChunks(chunkPrefix: string): Promise<string[]> {
    return (await list(this.chunks))
      .map(unsafe)
      .filter((name) => name.startsWith(chunkPrefix));
  }

  async list(): Promise<string[]> {
    return (await list(this.meta))
      .filter((name) => name.endsWith(".json"))
      .map((name) => unsafe(name.slice(0, -5)));
  }
}
