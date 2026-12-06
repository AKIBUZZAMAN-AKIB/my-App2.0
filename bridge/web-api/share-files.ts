/**
 * Item 1: navigator.share({ files }) and navigator.canShare({ files }).
 * Real first: a WebView whose own navigator.share is native is left alone. Otherwise the
 * shim adds file support on top of the text/URL share shim: files go to the host plugin,
 * which writes them to its cache and opens the Android share sheet (ACTION_SEND /
 * ACTION_SEND_MULTIPLE through FileProvider, read-only grant). Rejects like Chrome:
 * TypeError for unshareable data, NotAllowedError without user activation or when denied,
 * InvalidStateError while a share is open, AbortError when the user closes the sheet.
 */
import { boundedText, exclusive, requireSession, webApiError, webPlatformPlugin, type WebApiFeature } from './types';

export const SHARE_FILE_MAX_COUNT = 10;
export const SHARE_FILE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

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
  const name = String(value ?? '').replace(/[\\/\0:*?"<>|\u0000-\u001f]/g, '_').trim();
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
        const payload = validateShareFiles(args[0]);
        return exclusive(session, 'share', async () => {
          const result = await webPlatformPlugin().shareFiles(payload);
          if (!result?.completed) throw webApiError('ABORTED', 'Share canceled');
          return { completed: true };
        });
      },
    },
  }),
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
          return Promise.all(files.map((file) => file.arrayBuffer().then((buffer) => ({ name: file.name, type: String(file.type).toLowerCase(), data: bytesToB64(new Uint8Array(buffer)) }))))
            .then((list) => callDom('share.files', [{ files: list, title: data.title === undefined ? '' : String(data.title), text: data.text === undefined ? '' : String(data.text), url: data.url === undefined ? '' : new URL(String(data.url), location.href).href }], 'NotAllowedError'))
            .then(() => { sharingFiles = false; return undefined; }, (error) => { sharingFiles = false; throw error; });
        });
      }`,
};
