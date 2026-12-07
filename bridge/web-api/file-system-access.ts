/**
 * Item 4: File System Access (showOpenFilePicker / showSaveFilePicker / showDirectoryPicker,
 * FileSystemFileHandle, FileSystemDirectoryHandle, FileSystemWritableFileStream).
 *
 * Native backing (host process, NativeKitWebPlatform fs* methods): the Storage Access
 * Framework pickers (ACTION_OPEN_DOCUMENT / ACTION_CREATE_DOCUMENT / ACTION_OPEN_DOCUMENT_TREE)
 * through MiniAppActivityResultActivity, ContentResolver reads and writes, DocumentsContract
 * for folder listing, child lookup/creation and deletion.
 *
 * - Handles are random ids bound to the session (types.ts putHandle); a closed session
 *   drops them and the native side gives back the URI grants of the picked roots.
 * - Reads and writes move in 1 MiB chunks (one broker message is limited to ~2 MB).
 * - Writes are buffered in a host cache file and copied over the document only on close();
 *   abort() (or a closed session) discards them. 64 MiB per file.
 */
import { boundedInt, boundedText, dropHandle, exclusive, findHandles, getHandle, putHandle, requireSession, webApiError, webPlatformPlugin, type WebApiFeature, type WebApiSession } from './types';

export const FS_CHUNK_BYTES = 1024 * 1024;
export const FS_MAX_FILE_BYTES = 64 * 1024 * 1024;
const FS_LIST_PAGE = 500;

/**
 * writable: the page holds readwrite permission now. canWrite: the grant and the provider allow
 * a write, so requestPermission({ mode: 'readwrite' }) can upgrade without a new picker.
 */
type FsEntry = {
  uri: string; name: string; kind: 'file' | 'directory'; writable: boolean; canWrite: boolean; root: boolean; key: string;
  /** The folder listing one entries() walk pages through: fetched at offset 0, reused after. */
  listing?: Array<{ name: string; kind: 'file' | 'directory' }>;
};
type FsWriter = { writer: string; file: string };

const MIME = /^(\*|[a-z0-9!#$&^_.+-]+)\/(\*|[a-z0-9!#$&^_.+-]+)$/i;
const EXTENSION = /^\.[a-z0-9!#$%&'()+,\-;=@[\]^_`{}~]{1,16}$/i;

/** The MIME types of a picker's `types` option; TypeError (code TYPE) for a malformed entry. */
export function pickerMimeTypes(types: unknown): string[] {
  if (types == null) return [];
  if (!Array.isArray(types) || types.length > 32) throw webApiError('TYPE', 'types must be an array');
  const out = new Set<string>();
  for (const type of types) {
    const accept = type?.accept;
    if (!accept || typeof accept !== 'object' || Array.isArray(accept)) throw webApiError('TYPE', 'Each type needs an accept object');
    if (type.description != null && typeof type.description !== 'string') throw webApiError('TYPE', 'description must be a string');
    for (const [mime, extensions] of Object.entries(accept)) {
      if (!MIME.test(mime)) throw webApiError('TYPE', `Invalid MIME type: ${mime}`);
      const list = typeof extensions === 'string' ? [extensions] : extensions;
      if (!Array.isArray(list) || list.some((extension) => typeof extension !== 'string' || !EXTENSION.test(extension))) throw webApiError('TYPE', `Invalid extension for ${mime}`);
      out.add(mime.toLowerCase());
    }
  }
  return Array.from(out);
}

/** A child name the spec accepts: non-empty, not `.`/`..`, no path separator. */
export function validEntryName(name: unknown): string {
  const text = boundedText(name, 255, 'Name');
  if (!text || text === '.' || text === '..' || /[/\\\u0000]/.test(text)) throw webApiError('TYPE', 'Name is not allowed');
  return text;
}

const entryKeys = new Map<string, Map<string, string>>();
function keyFor(session: WebApiSession, uri: string): string {
  let keys = entryKeys.get(session.id);
  if (!keys) { keys = new Map(); entryKeys.set(session.id, keys); }
  let key = keys.get(uri);
  if (!key) { key = crypto.randomUUID(); keys.set(uri, key); }
  return key;
}

/**
 * Read-only by default (the File System Access permission model): `writable` is true only when
 * the caller says so (a save picker, a folder picked with mode 'readwrite', a child of a
 * readwrite folder that the provider lets us write).
 */
function publish(session: WebApiSession, raw: any, root: boolean, writable = false) {
  const kind = raw?.kind === 'directory' ? 'directory' : 'file';
  const canWrite = raw?.writable === true;
  const entry: FsEntry = { uri: String(raw?.uri ?? ''), name: String(raw?.name ?? ''), kind, writable: writable && (canWrite || (root && kind === 'file')), canWrite, root, key: '' };
  if (!entry.uri) throw webApiError('OPERATION', 'The picker returned no document');
  entry.key = keyFor(session, entry.uri);
  const handle = putHandle(session, kind === 'directory' ? 'fsdir' : 'fsfile', entry);
  return { handle, name: entry.name, kind, key: entry.key, writable: entry.writable };
}

function anyEntry(session: WebApiSession, id: unknown): [FsEntry, 'fsfile' | 'fsdir'] {
  try { return [getHandle<FsEntry>(session, 'fsfile', id), 'fsfile']; } catch { return [getHandle<FsEntry>(session, 'fsdir', id), 'fsdir']; }
}

async function pick(context: any, mode: 'open' | 'save' | 'directory', options: any) {
  const session = requireSession(context);
  const plugin = webPlatformPlugin();
  const mimeTypes = mode === 'directory' ? [] : pickerMimeTypes(options?.types);
  const suggestedName = options?.suggestedName == null ? undefined : validEntryName(options.suggestedName);
  return exclusive(session, 'file picker', async () => {
    // A folder is read-only unless the page asked for mode 'readwrite' (then the system picker
    // asks for write access too); an opened file starts read-only, a saved file is writable.
    const readwrite = mode === 'save' || (mode === 'directory' && options?.mode === 'readwrite');
    const result = await plugin.fsPick({
      appId: session.app.id, sessionId: session.id, mode, multiple: mode === 'open' && options?.multiple === true, mimeTypes,
      ...(suggestedName ? { suggestedName } : {}), ...(mode === 'directory' ? { writeAccess: readwrite } : {}),
    });
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    if (!entries.length) throw webApiError('ABORTED', 'The user aborted a request.');
    return entries.slice(0, mode === 'open' && options?.multiple === true ? 100 : 1).map((raw: any) => publish(session, raw, true, readwrite));
  });
}

export const fileSystemAccessFeature: WebApiFeature = {
  id: 'fileSystemAccess',
  shims: ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker', 'FileSystemHandle', 'FileSystemFileHandle', 'FileSystemDirectoryHandle', 'FileSystemWritableFileStream'],
  longMethods: ['fileSystem.showOpenFilePicker', 'fileSystem.showSaveFilePicker', 'fileSystem.showDirectoryPicker', 'fileSystem.requestPermission'],
  methods: () => ({
    'fileSystem.showOpenFilePicker': { capability: 'fileSystemAccess', run: (context, [options]) => pick(context, 'open', options) },
    'fileSystem.showSaveFilePicker': { capability: 'fileSystemAccess', run: (context, [options]) => pick(context, 'save', options) },
    'fileSystem.showDirectoryPicker': { capability: 'fileSystemAccess', run: (context, [options]) => pick(context, 'directory', options) },
    'fileSystem.read': {
      capability: 'fileSystemAccess',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = getHandle<FsEntry>(session, 'fsfile', options?.handle);
        const offset = boundedInt(options?.offset, 0, FS_MAX_FILE_BYTES, 0);
        const length = boundedInt(options?.length, 0, FS_CHUNK_BYTES, FS_CHUNK_BYTES);
        const result = await webPlatformPlugin().fsRead({ uri: entry.uri, offset, length });
        const size = Number(result?.size ?? 0);
        if (size > FS_MAX_FILE_BYTES) throw webApiError('NOT_READABLE', `The file is larger than ${FS_MAX_FILE_BYTES} bytes`);
        return { data: String(result?.data ?? ''), size, type: String(result?.type ?? ''), lastModified: Number(result?.lastModified ?? 0), name: entry.name };
      },
    },
    'fileSystem.write': {
      capability: 'fileSystemAccess',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const plugin = webPlatformPlugin();
        const op = String(options?.op ?? '');
        if (op === 'open') {
          const entry = getHandle<FsEntry>(session, 'fsfile', options?.handle);
          if (!entry.writable) throw webApiError('NOT_ALLOWED', 'This file was not opened for writing');
          const result = await plugin.fsWriteBegin({ uri: entry.uri, keepExistingData: options?.keepExistingData === true, maxBytes: FS_MAX_FILE_BYTES });
          return { writer: putHandle(session, 'fswriter', { writer: String(result.writer), file: String(options.handle) } satisfies FsWriter), size: Number(result?.size ?? 0) };
        }
        const writer = getHandle<FsWriter>(session, 'fswriter', options?.writer);
        if (op === 'write') {
          const data = String(options?.data ?? '');
          if (data.length > Math.ceil(FS_CHUNK_BYTES / 3) * 4 + 4) throw webApiError('TYPE', 'Write chunk is too large');
          const position = boundedInt(options?.position, 0, FS_MAX_FILE_BYTES, 0);
          return plugin.fsWriteChunk({ writer: writer.writer, position, data, maxBytes: FS_MAX_FILE_BYTES });
        }
        if (op === 'truncate') return plugin.fsWriteTruncate({ writer: writer.writer, size: boundedInt(options?.size, 0, FS_MAX_FILE_BYTES, 0), maxBytes: FS_MAX_FILE_BYTES });
        if (op === 'close' || op === 'abort') {
          dropHandle(session, options?.writer);
          if (op === 'close') return plugin.fsWriteCommit({ writer: writer.writer });
          return plugin.fsWriteAbort({ writer: writer.writer });
        }
        throw webApiError('TYPE', 'Unknown write operation');
      },
    },
    'fileSystem.list': {
      capability: 'fileSystemAccess',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const dir = getHandle<FsEntry>(session, 'fsdir', options?.handle);
        const offset = boundedInt(options?.offset, 0, 10_000, 0);
        // The folder is listed once per walk (offset 0); later pages come from that listing
        // instead of listing the whole folder again for every page.
        if (offset === 0 || !dir.listing) {
          const result = await webPlatformPlugin().fsList({ uri: dir.uri });
          dir.listing = (Array.isArray(result?.entries) ? result.entries : []).slice(0, 10_000)
            .map((item: any) => ({ name: String(item.name), kind: item.kind === 'directory' ? 'directory' as const : 'file' as const }));
        }
        const all = dir.listing;
        const page = all.slice(offset, offset + FS_LIST_PAGE);
        const done = offset + FS_LIST_PAGE >= all.length;
        if (done) dir.listing = undefined;
        return { entries: page, done };
      },
    },
    'fileSystem.getEntry': {
      capability: 'fileSystemAccess',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const dir = getHandle<FsEntry>(session, 'fsdir', options?.handle);
        const name = validEntryName(options?.name);
        const kind = options?.kind === 'directory' ? 'directory' : 'file';
        const create = options?.create === true;
        if (create && !dir.writable) throw webApiError('NOT_ALLOWED', 'The folder was not opened for writing; call requestPermission({ mode: "readwrite" }) first');
        const result = await webPlatformPlugin().fsGetEntry({ uri: dir.uri, name, kind, create });
        // A child is writable only inside a readwrite folder, and only when the provider allows it.
        return publish(session, { ...result, kind }, false, dir.writable);
      },
    },
    'fileSystem.removeEntry': {
      capability: 'fileSystemAccess',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const dir = getHandle<FsEntry>(session, 'fsdir', options?.handle);
        if (!dir.writable) throw webApiError('NOT_ALLOWED', 'The folder was not opened for writing; call requestPermission({ mode: "readwrite" }) first');
        await webPlatformPlugin().fsRemoveEntry({ uri: dir.uri, name: validEntryName(options?.name), recursive: options?.recursive === true });
        return {};
      },
    },
    'fileSystem.requestPermission': {
      capability: 'fileSystemAccess',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const [entry] = anyEntry(session, options?.handle);
        if (options?.mode !== 'readwrite' || entry.writable) return { state: entry.writable || options?.mode !== 'readwrite' ? 'granted' : 'denied', writable: entry.writable };
        // An opened file held read-only: never upgraded silently (the plan's readwrite prompt).
        // The system picker opens again at that file; the user picking the same file, with a
        // grant the provider lets us write, is the consent. A child of a read-only folder is
        // upgraded through its folder instead.
        if (entry.kind === 'file') {
          if (!entry.root) return { state: 'denied', writable: false };
          const plugin = webPlatformPlugin();
          const result = await exclusive(session, 'file picker', () => plugin.fsPick({
            appId: session.app.id, sessionId: session.id, mode: 'open', multiple: false, mimeTypes: [], initialUri: entry.uri,
          }));
          const picked = Array.isArray(result?.entries) ? result.entries[0] : undefined;
          if (picked && String(picked.uri ?? '') === entry.uri && picked.writable === true) {
            entry.writable = true; entry.canWrite = true;
            return { state: 'granted', writable: true };
          }
          if (picked?.uri && String(picked.uri) !== entry.uri) { try { await plugin.fsRelease({ uris: [String(picked.uri)] }); } catch { /* best effort */ } }
          return { state: 'denied', writable: false };
        }
        // A picked folder held read-only: ask the system picker again, with write access, at that
        // folder. The user picking the same folder is the consent.
        if (entry.kind === 'directory' && entry.root) {
          const plugin = webPlatformPlugin();
          const result = await exclusive(session, 'file picker', () => plugin.fsPick({
            appId: session.app.id, sessionId: session.id, mode: 'directory', multiple: false, mimeTypes: [], writeAccess: true, initialUri: entry.uri,
          }));
          const picked = Array.isArray(result?.entries) ? result.entries[0] : undefined;
          if (picked && String(picked.uri ?? '') === entry.uri && picked.writable === true) {
            entry.writable = true; entry.canWrite = true;
            return { state: 'granted', writable: true };
          }
          if (picked?.uri && String(picked.uri) !== entry.uri) { try { await plugin.fsRelease({ uris: [String(picked.uri)] }); } catch { /* best effort */ } }
        }
        return { state: 'denied', writable: false };
      },
    },
    'fileSystem.release': {
      capability: 'fileSystemAccess',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const ids: unknown[] = Array.isArray(options?.handles) ? options.handles.slice(0, 256) : [options?.handle];
        const uris: string[] = [];
        for (const id of ids) {
          let entry: FsEntry | undefined;
          try { entry = anyEntry(session, id)[0]; } catch { continue; }
          dropHandle(session, id);
          if (entry.root && !findHandles<FsEntry>(session, entry.kind === 'directory' ? 'fsdir' : 'fsfile').some(([, other]) => other.uri === entry!.uri)) uris.push(entry.uri);
        }
        if (uris.length) { try { await webPlatformPlugin().fsRelease({ uris }); } catch { /* best effort */ } }
        return {};
      },
    },
  }),
  release: async (session) => {
    entryKeys.delete(session.id);
    const writers = findHandles<FsWriter>(session, 'fswriter');
    const roots = [...findHandles<FsEntry>(session, 'fsfile'), ...findHandles<FsEntry>(session, 'fsdir')].filter(([, entry]) => entry.root).map(([, entry]) => entry.uri);
    if (!writers.length && !roots.length) return;
    let plugin: any;
    try { plugin = webPlatformPlugin(); } catch { return; }
    await Promise.all(writers.map(([, writer]) => plugin.fsWriteAbort({ writer: writer.writer }).catch(() => undefined)));
    if (roots.length) await plugin.fsRelease({ uris: Array.from(new Set(roots)) }).catch(() => undefined);
  },
  shim: String.raw`
    if (typeof window.showOpenFilePicker !== 'function' && typeof window.showDirectoryPicker !== 'function') {
      const CHUNK = ${FS_CHUNK_BYTES};
      const MAX_FILE = ${FS_MAX_FILE_BYTES};
      const registry = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry((handle) => { call('fileSystem.release', { handle }).catch(() => {}); }) : null;
      const internal = new WeakMap();
      const state = (handle) => { const value = internal.get(handle); if (!value) throw new TypeError('Illegal invocation'); return value; };
      const checkName = (name) => { const text = String(name); if (!text || text === '.' || text === '..' || /[\/\\]/.test(text)) throw new TypeError('Name is not allowed.'); return text; };
      const resolveHandle = async (handle) => {
        const s = state(handle);
        if (!s.id) {
          if (!s.pending) s.pending = callDom('fileSystem.getEntry', [{ handle: await resolveHandle(s.parent), name: s.name, kind: s.kind, create: false }], 'NotFoundError').then((result) => { s.id = result.handle; s.key = result.key; s.writable = result.writable; if (registry) registry.register(handle, s.id); return s.id; }, (error) => { s.pending = null; throw error; });
          return s.pending;
        }
        return s.id;
      };
      const make = (kind, init) => {
        const handle = Object.create(kind === 'directory' ? FileSystemDirectoryHandle.prototype : FileSystemFileHandle.prototype);
        internal.set(handle, Object.assign({ kind }, init));
        if (init.id && registry) registry.register(handle, init.id);
        return handle;
      };
      const fromResult = (result) => make(result.kind, { id: result.handle, name: result.name, key: result.key, writable: result.writable === true });

      class FileSystemHandle {
        constructor() { throw new TypeError('Illegal constructor'); }
        get kind() { return state(this).kind; }
        get name() { return state(this).name; }
        async isSameEntry(other) {
          if (!other || !internal.has(other)) throw new TypeError('Not a FileSystemHandle');
          if (state(other).kind !== state(this).kind) return false;
          await resolveHandle(this); await resolveHandle(other);
          return state(this).key === state(other).key;
        }
        async queryPermission(descriptor) {
          const mode = descriptor && descriptor.mode === 'readwrite' ? 'readwrite' : 'read';
          await resolveHandle(this);
          // readwrite not held yet: requestPermission (or the first write) asks the user.
          return mode === 'read' || state(this).writable ? 'granted' : 'prompt';
        }
        async requestPermission(descriptor) {
          requireActivation('requestPermission');
          const mode = descriptor && descriptor.mode === 'readwrite' ? 'readwrite' : 'read';
          if (mode === 'read') { await resolveHandle(this); return 'granted'; }
          return askWrite(this);
        }
      }
      class FileSystemFileHandle extends FileSystemHandle {
        async getFile() {
          const handle = await resolveHandle(this);
          const parts = [];
          let offset = 0; let size = Infinity; let meta = null;
          while (offset < size) {
            const result = await callDom('fileSystem.read', [{ handle, offset, length: CHUNK }], 'NotReadableError');
            meta = meta || result;
            size = Number(result.size) || 0;
            if (size > MAX_FILE) throw dom('NotReadableError', 'The file is too large');
            const bytes = b64ToBytes(result.data);
            if (!bytes.length) break;
            parts.push(bytes); offset += bytes.length;
          }
          return new File(parts, state(this).name, { type: (meta && meta.type) || '', lastModified: (meta && meta.lastModified) || Date.now() });
        }
        async createWritable(options) {
          await ensureWritable(this);
          const handle = await resolveHandle(this);
          const opened = await callDom('fileSystem.write', [{ op: 'open', handle, keepExistingData: !!(options && options.keepExistingData) }], 'NotAllowedError');
          return makeWritable(opened.writer, Number(opened.size) || 0);
        }
      }
      // Every write (createWritable, getFileHandle({ create }), removeEntry) asks for readwrite
      // first on a read-only handle; a denied prompt is a NotAllowedError.
      async function askWrite(target) {
        const handle = await resolveHandle(target);
        if (state(target).writable) return 'granted';
        try {
          const result = await callDom('fileSystem.requestPermission', [{ handle, mode: 'readwrite' }], 'NotAllowedError');
          if (result && result.writable === true) state(target).writable = true;
          return result && result.state === 'granted' ? 'granted' : 'denied';
        } catch (error) {
          return 'denied';
        }
      }
      async function ensureWritable(target) {
        if (state(target).writable) return;
        const result = await askWrite(target);
        if (result !== 'granted') throw new DOMException('Write permission was not granted.', 'NotAllowedError');
      }
      class FileSystemDirectoryHandle extends FileSystemHandle {
        async getFileHandle(name, options) { return this.__child(name, 'file', options); }
        async getDirectoryHandle(name, options) { return this.__child(name, 'directory', options); }
        async __child(name, kind, options) {
          const text = checkName(name);
          if (options && options.create) await ensureWritable(this);
          const result = await callDom('fileSystem.getEntry', [{ handle: await resolveHandle(this), name: text, kind, create: !!(options && options.create) }], 'NotFoundError');
          return fromResult(Object.assign({}, result, { kind }));
        }
        async removeEntry(name, options) {
          await ensureWritable(this);
          await callDom('fileSystem.removeEntry', [{ handle: await resolveHandle(this), name: checkName(name), recursive: !!(options && options.recursive) }], 'NotFoundError');
        }
        async resolve(possibleDescendant) {
          if (!possibleDescendant || !internal.has(possibleDescendant)) throw new TypeError('Not a FileSystemHandle');
          if (await this.isSameEntry(possibleDescendant)) return [];
          const path = []; let node = state(possibleDescendant);
          while (node && node.parent) { path.unshift(node.name); if (node.parent === this) return path; node = state(node.parent); }
          return null;
        }
        async *entries() {
          const handle = await resolveHandle(this);
          let offset = 0;
          for (;;) {
            const page = await callDom('fileSystem.list', [{ handle, offset }], 'NotFoundError');
            for (const item of page.entries || []) yield [item.name, make(item.kind, { name: item.name, parent: this })];
            offset += (page.entries || []).length;
            if (page.done || !(page.entries || []).length) return;
          }
        }
        async *keys() { for await (const [name] of this.entries()) yield name; }
        async *values() { for await (const [, handle] of this.entries()) yield handle; }
      }
      FileSystemDirectoryHandle.prototype[Symbol.asyncIterator] = FileSystemDirectoryHandle.prototype.entries;

      const Base = typeof WritableStream === 'function' ? WritableStream : class {};
      class FileSystemWritableFileStream extends Base {
        constructor() { throw new TypeError('Illegal constructor'); }
      }
      const makeWritable = (writer, initialSize) => {
        let cursor = 0; let size = initialSize; let closed = false; let chain = Promise.resolve();
        const op = (fn) => { const next = chain.then(() => { if (closed) throw new TypeError('The stream is closed'); return fn(); }); chain = next.catch(() => {}); return next; };
        const writeBytes = async (bytes, position) => {
          if (position + bytes.length > MAX_FILE) throw dom('QuotaExceededError', 'The file would be larger than ' + MAX_FILE + ' bytes');
          for (let start = 0; start < bytes.length; start += CHUNK) {
            const piece = bytes.subarray(start, Math.min(bytes.length, start + CHUNK));
            await callDom('fileSystem.write', [{ op: 'write', writer, position: position + start, data: bytesToB64(piece) }], 'InvalidStateError');
          }
          size = Math.max(size, position + bytes.length);
          cursor = position + bytes.length;
        };
        const handleChunk = async (chunk) => {
          if (chunk && typeof chunk === 'object' && !(chunk instanceof ArrayBuffer) && !ArrayBuffer.isView(chunk) && !(typeof Blob !== 'undefined' && chunk instanceof Blob) && 'type' in chunk) {
            if (chunk.type === 'seek') { if (typeof chunk.position !== 'number' || chunk.position < 0) throw new TypeError('seek needs a position'); cursor = chunk.position; return; }
            if (chunk.type === 'truncate') {
              if (typeof chunk.size !== 'number' || chunk.size < 0) throw new TypeError('truncate needs a size');
              if (chunk.size > MAX_FILE) throw dom('QuotaExceededError', 'The file would be too large');
              await callDom('fileSystem.write', [{ op: 'truncate', writer, size: chunk.size }], 'InvalidStateError');
              size = chunk.size; if (cursor > size) cursor = size; return;
            }
            if (chunk.type === 'write') {
              if (chunk.data === undefined || chunk.data === null) throw new TypeError('write needs data');
              const position = typeof chunk.position === 'number' ? chunk.position : cursor;
              return writeBytes(await toBytes(chunk.data), position);
            }
            throw new TypeError('Unknown write type');
          }
          return writeBytes(await toBytes(chunk), cursor);
        };
        const close = () => op(async () => { closed = true; await callDom('fileSystem.write', [{ op: 'close', writer }], 'InvalidStateError'); });
        const abort = () => { if (closed) return Promise.resolve(); closed = true; return chain.then(() => call('fileSystem.write', { op: 'abort', writer })).then(() => undefined, () => undefined); };
        let stream;
        if (Base !== Object && typeof WritableStream === 'function') {
          stream = new WritableStream({ write: (chunk) => op(() => handleChunk(chunk)), close: () => close(), abort: () => abort() });
          Object.setPrototypeOf(stream, FileSystemWritableFileStream.prototype);
        } else stream = Object.create(FileSystemWritableFileStream.prototype);
        define(stream, 'write', (data) => op(() => handleChunk(data)));
        define(stream, 'seek', (position) => op(() => handleChunk({ type: 'seek', position })));
        define(stream, 'truncate', (newSize) => op(() => handleChunk({ type: 'truncate', size: newSize })));
        define(stream, 'close', () => close());
        define(stream, 'abort', () => abort());
        return stream;
      };

      const pickerCall = (method, options) => {
        if (!isTop()) return Promise.reject(dom('SecurityError', 'Pickers are only available in the top-level frame'));
        try { requireActivation(method); } catch (error) { return Promise.reject(dom('SecurityError', error.message)); }
        return callDom('fileSystem.' + method, [options || {}], 'AbortError');
      };
      define(window, 'showOpenFilePicker', function showOpenFilePicker(options) { return pickerCall('showOpenFilePicker', options).then((list) => list.map(fromResult)); });
      define(window, 'showSaveFilePicker', function showSaveFilePicker(options) { return pickerCall('showSaveFilePicker', options).then((list) => fromResult(list[0])); });
      define(window, 'showDirectoryPicker', function showDirectoryPicker(options) { return pickerCall('showDirectoryPicker', options).then((list) => fromResult(list[0])); });
      define(window, 'FileSystemHandle', FileSystemHandle);
      define(window, 'FileSystemFileHandle', FileSystemFileHandle);
      define(window, 'FileSystemDirectoryHandle', FileSystemDirectoryHandle);
      define(window, 'FileSystemWritableFileStream', FileSystemWritableFileStream);
    }`,
};
