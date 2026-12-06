/**
 * Item 1: navigator.share({ files }) and navigator.canShare({ files }).
 * Real first: a WebView whose own navigator.share is native is left alone. Otherwise the
 * shim adds file support on top of the text/URL share shim: files go to the host plugin,
 * which writes them to its cache and opens the Android share sheet (ACTION_SEND /
 * ACTION_SEND_MULTIPLE through FileProvider, read-only grant). Rejects like Chrome:
 * TypeError for unshareable data, NotAllowedError without user activation or when denied,
 * InvalidStateError while a share is open, AbortError when the user closes the sheet.
 */
import { boundedText, dropHandle, exclusive, getHandle, putHandle, requireSession, webApiError, webPlatformPlugin, type WebApiFeature, type WebApiSession } from './types';

export const SHARE_FILE_MAX_COUNT = 10;
export const SHARE_FILE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
/**
 * One broker message holds at most ~2.8M characters (IsolatedBrowserBrokerService
 * MAX_MESSAGE_CHARS), less than 8 MiB of base64. File bytes are therefore staged in the host
 * first, in chunks of 768 KiB (a multiple of 3, so the base64 pieces join unchanged), and
 * share.files names the staged file instead of carrying its bytes.
 */
export const SHARE_STAGE_CHUNK_BYTES = 768 * 1024;
type ShareStage = { chunks: string[]; bytes: number };

function stagedBytes(session: WebApiSession, extra: number): void {
  // All open stages of the session together stay within the share limit.
  let total = extra;
  for (const stage of stagesOf(session)) total += stage.bytes;
  if (total > SHARE_FILE_MAX_TOTAL_BYTES) throw webApiError('NOT_ALLOWED', 'The files are too large to share');
}
const openStages = new Map<string, Set<ShareStage>>();
function stagesOf(session: WebApiSession): Set<ShareStage> {
  let set = openStages.get(session.id);
  if (!set) { set = new Set(); openStages.set(session.id, set); }
  return set;
}

/** share.stage: begin / append / discard a staged file (bytes only; grants nothing). */
export function shareStage(session: WebApiSession, options: any): any {
  const op = String(options?.op ?? '');
  if (op === 'begin') {
    const stage: ShareStage = { chunks: [], bytes: 0 };
    stagesOf(session).add(stage);
    if (stagesOf(session).size > SHARE_FILE_MAX_COUNT) { stagesOf(session).delete(stage); throw webApiError('TYPE', `Share between 1 and ${SHARE_FILE_MAX_COUNT} files`); }
    return { stage: putHandle(session, 'sharestage', stage) };
  }
  const stage = getHandle<ShareStage>(session, 'sharestage', options?.stage);
  if (op === 'append') {
    const data = String(options?.data ?? '');
    if (data.length > Math.ceil(SHARE_STAGE_CHUNK_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw webApiError('TYPE', 'File data must be base64');
    if (stage.chunks.length && /=$/.test(stage.chunks[stage.chunks.length - 1])) throw webApiError('TYPE', 'Only the last chunk may be padded');
    const bytes = Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    stagedBytes(session, bytes);
    stage.chunks.push(data);
    stage.bytes += bytes;
    return { bytes: stage.bytes };
  }
  if (op === 'discard') {
    stagesOf(session).delete(stage);
    dropHandle(session, options?.stage);
    return {};
  }
  throw webApiError('TYPE', 'Unknown stage operation');
}

/** Replaces each file's `stage` handle by its bytes (the stage is consumed). */
export function resolveStagedFiles(session: WebApiSession, input: any): any {
  if (!Array.isArray(input?.files)) return input;
  const files = input.files.map((file: any) => {
    if (file?.stage === undefined) return file;
    const stage = getHandle<ShareStage>(session, 'sharestage', file.stage);
    stagesOf(session).delete(stage);
    dropHandle(session, file.stage);
    return { name: file?.name, type: file?.type, data: stage.chunks.join('') };
  });
  return { ...input, files };
}

/** Chrome's permitted share file types (Web Share Level 2 on Android), by MIME type. */
export const SHARE_FILE_TYPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'application/pdf': ['pdf'],
  'audio/flac': ['flac'], 'audio/x-m4a': ['m4a'], 'audio/mpeg': ['mp3'], 'audio/mp3': ['mp3'], 'audio/ogg': ['oga', 'ogg', 'opus'], 'audio/wav': ['wav'], 'audio/x-wav': ['wav'], 'audio/webm': ['weba'], 'audio/mp4': ['m4a'],
  'image/avif': ['avif'], 'image/bmp': ['bmp'], 'image/gif': ['gif'], 'image/x-icon': ['ico'], 'image/jpeg': ['jfif', 'jpeg', 'jpg', 'pjp', 'pjpeg'], 'image/png': ['png'], 'image/svg+xml': ['svg', 'svgz'], 'image/tiff': ['tif', 'tiff'], 'image/webp': ['webp'], 'image/x-xbitmap': ['xbm'],
  'text/css': ['css'], 'text/csv': ['csv'], 'text/html': ['html', 'htm', 'shtm', 'shtml'], 'text/plain': ['text', 'txt'],
  'video/mp4': ['m4v', 'mp4'], 'video/mpeg': ['mpeg', 'mpg'], 'video/ogg': ['ogm', 'ogv'], 'video/webm': ['webm'],
});

export function shareFileTypeAllowed(name: string, type: string): boolean {
  const extensions = SHARE_FILE_TYPES[type.toLowerCase()];
  if (!extensions) return false;
  const dot = name.lastIndexOf('.');
  return dot > 0 && extensions.includes(name.slice(dot + 1).toLowerCase());
}

function safeFileName(value: unknown): string {
  const raw = String(value ?? '');
  // A path separator is never part of a file name: refuse it (the native side refuses it too).
  if (/[\\/\u0000]/.test(raw)) throw webApiError('TYPE', 'Invalid file name');
  const name = raw.replace(/[:*?"<>|\u0001-\u001f]/g, '_').trim();
  if (!name || name === '.' || name === '..' || name.length > 128) throw webApiError('TYPE', 'Invalid file name');
  return name;
}

export function validateShareFiles(input: any): { files: Array<{ name: string; type: string; data: string }>; title: string; text: string; url: string } {
  const list = Array.isArray(input?.files) ? input.files : [];
  if (!list.length || list.length > SHARE_FILE_MAX_COUNT) throw webApiError('TYPE', `Share between 1 and ${SHARE_FILE_MAX_COUNT} files`);
  let total = 0;
  const files = list.map((file: any) => {
    const name = safeFileName(file?.name);
    const type = String(file?.type ?? '').toLowerCase();
    if (!shareFileTypeAllowed(name, type)) throw webApiError('NOT_ALLOWED', `Permission denied: files of type ${type || 'unknown'} cannot be shared`);
    const data = String(file?.data ?? '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw webApiError('TYPE', 'File data must be base64');
    total += Math.floor(data.length * 3 / 4);
    return { name, type, data };
  });
  if (total > SHARE_FILE_MAX_TOTAL_BYTES) throw webApiError('NOT_ALLOWED', 'The files are too large to share');
  const url = boundedText(input?.url, 2048, 'url');
  if (url && !/^https?:\/\//i.test(url)) throw webApiError('TYPE', 'Only http(s) URLs can be shared');
  return { files, title: boundedText(input?.title, 256, 'title'), text: boundedText(input?.text, 4096, 'text'), url };
}

export const shareFilesFeature: WebApiFeature = {
  id: '1. Share with files',
  shims: ['navigator.share (files)', 'navigator.canShare (files)'],
  longMethods: ['share.files'],
  methods: () => ({
    'share.files': {
      capability: 'shareFiles',
      run: async (context, args) => {
        const session = requireSession(context);
        const payload = validateShareFiles(resolveStagedFiles(session, args[0]));
        return exclusive(session, 'share', async () => {
          const result = await webPlatformPlugin().shareFiles(payload);
          if (!result?.completed) throw webApiError('ABORTED', 'Share canceled');
          return { completed: true };
        });
      },
    },
    'share.stage': {
      capability: 'shareFiles',
      run: async (context, args) => shareStage(requireSession(context), args[0]),
    },
  }),
  release: (session) => { openStages.delete(session.id); },
  shim: String.raw`
      const nativeShare = typeof navigator.share === 'function' && /\[native code\]/.test(Function.prototype.toString.call(navigator.share));
      if (!nativeShare) {
        const textShare = typeof navigator.share === 'function' ? navigator.share : null;
        const textCanShare = typeof navigator.canShare === 'function' ? navigator.canShare : null;
        const TYPES = ${JSON.stringify(SHARE_FILE_TYPES)};
        const typeOk = (file) => { const list = TYPES[String(file.type || '').toLowerCase()]; const dot = String(file.name).lastIndexOf('.'); return !!list && dot > 0 && list.indexOf(String(file.name).slice(dot + 1).toLowerCase()) >= 0; };
        const isFile = (file) => typeof File !== 'undefined' && file instanceof File;
        const hasFiles = (data) => data && data.files !== undefined && data.files !== null;
        const filesOk = (data) => {
          let files; try { files = Array.from(data.files); } catch { return false; }
          if (!files.length || files.length > ${SHARE_FILE_MAX_COUNT}) return false;
          let total = 0;
          for (const file of files) { if (!isFile(file) || !typeOk(file)) return false; total += file.size; }
          if (total > ${SHARE_FILE_MAX_TOTAL_BYTES}) return false;
          if (data.url !== undefined) { try { const u = new URL(String(data.url), location.href); if (!/^https?:$/.test(u.protocol)) return false; } catch { return false; } }
          return true;
        };
        let sharingFiles = false;
        define(Navigator.prototype, 'canShare', function canShare(data) {
          if (hasFiles(data)) return filesOk(data);
          return textCanShare ? textCanShare.call(this, data) : false;
        });
        define(Navigator.prototype, 'share', function share(data) {
          if (!hasFiles(data)) return textShare ? textShare.call(this, data) : Promise.reject(dom('NotSupportedError', 'navigator.share is not supported'));
          if (!filesOk(data)) {
            let files = []; try { files = Array.from(data.files); } catch {}
            if (files.length && files.every(isFile) && files.some((f) => !typeOk(f))) return Promise.reject(dom('NotAllowedError', 'Permission denied: this file type cannot be shared'));
            return Promise.reject(new TypeError('Invalid share data'));
          }
          if (!hasActivation()) return Promise.reject(dom('NotAllowedError', 'navigator.share() requires transient user activation'));
          if (sharingFiles) return Promise.reject(dom('InvalidStateError', 'A share is already in progress'));
          sharingFiles = true;
          const files = Array.from(data.files);
          const CHUNK = ${SHARE_STAGE_CHUNK_BYTES};
          const stages = [];
          const stageFile = async (file) => {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const { stage } = await callDom('share.stage', [{ op: 'begin' }], 'NotAllowedError');
            stages.push(stage);
            for (let start = 0; start < bytes.length; start += CHUNK) await callDom('share.stage', [{ op: 'append', stage, data: bytesToB64(bytes.subarray(start, Math.min(bytes.length, start + CHUNK))) }], 'NotAllowedError');
            return { name: file.name, type: String(file.type).toLowerCase(), stage };
          };
          const discard = () => { for (const stage of stages) call('share.stage', { op: 'discard', stage }).catch(() => {}); };
          return files.reduce((chain, file) => chain.then((list) => stageFile(file).then((entry) => list.concat([entry]))), Promise.resolve([]))
            .catch((error) => { discard(); throw error; })
            .then((list) => callDom('share.files', [{ files: list, title: data.title === undefined ? '' : String(data.title), text: data.text === undefined ? '' : String(data.text), url: data.url === undefined ? '' : new URL(String(data.url), location.href).href }], 'NotAllowedError'))
            .then(() => { sharingFiles = false; return undefined; }, (error) => { sharingFiles = false; discard(); throw error; });
        });
      }`,
};
