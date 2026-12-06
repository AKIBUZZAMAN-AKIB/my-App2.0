/**
 * Item 9: Media Session (navigator.mediaSession, MediaMetadata).
 *
 * Android WebView ships navigator.mediaSession but shows no system UI for it, so the real
 * object stays and is mirrored to a host-process android.media.session.MediaSession with a
 * MediaStyle notification (lock screen / shade). The native session starts with the
 * `mediaSession.actions` subscription (entry: trusted prompt); metadata, playback state,
 * position and the list of handled actions go through the handle method
 * `mediaSession.update`. Presses on the system controls come back as `action` events and run
 * the page's action handlers.
 */
import { boundedText, dropHandle, getHandle, putHandle, requireSession, webApiError, webPlatformPlugin, type WebApiFeature } from './types';
import { onPlatformEvent } from './platform-events';

export const MEDIA_SESSION_ACTIONS = ['play', 'pause', 'stop', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'seekto'] as const;
export const MEDIA_PLAYBACK_STATES = ['none', 'paused', 'playing'] as const;
/** Largest artwork the host passes to the notification (Base64 of the decoded image bytes). */
export const MAX_ARTWORK_BASE64 = 700_000;

type MediaHandle = { id: string; ended?: boolean };

function finiteOr(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/** Validates one `mediaSession.update` payload into the plugin's shape. */
export function normalizeMediaUpdate(input: any): { title: string; artist: string; album: string; artwork: string; artworkType: string; state: string; duration: number; position: number; rate: number; actions: string[] } {
  const metadata = input?.metadata && typeof input.metadata === 'object' ? input.metadata : {};
  const state = String(input?.playbackState ?? 'none');
  if (!(MEDIA_PLAYBACK_STATES as readonly string[]).includes(state)) throw webApiError('TYPE', `Invalid playbackState: ${state}`);
  const actions = Array.isArray(input?.actions) ? input.actions.map(String).filter((action: string) => (MEDIA_SESSION_ACTIONS as readonly string[]).includes(action)) : [];
  const artwork = typeof input?.artwork === 'string' ? input.artwork : '';
  if (artwork.length > MAX_ARTWORK_BASE64 || (artwork && !/^[A-Za-z0-9+/]+={0,2}$/.test(artwork))) throw webApiError('TYPE', 'Invalid artwork');
  const position = input?.position && typeof input.position === 'object' ? input.position : {};
  const duration = Math.max(0, finiteOr(position.duration, 0));
  const rate = finiteOr(position.playbackRate, 1);
  const at = Math.min(duration || Number.MAX_SAFE_INTEGER, Math.max(0, finiteOr(position.position, 0)));
  return {
    title: boundedText(metadata.title ?? '', 1024, 'title'),
    artist: boundedText(metadata.artist ?? '', 1024, 'artist'),
    album: boundedText(metadata.album ?? '', 1024, 'album'),
    artwork,
    artworkType: boundedText(input?.artworkType ?? '', 100, 'artworkType'),
    state, duration, position: at, rate: rate === 0 ? 0 : rate,
    actions: Array.from(new Set(actions)),
  };
}

export const mediaSessionFeature: WebApiFeature = {
  id: 'mediaSession',
  shims: ['navigator.mediaSession', 'MediaMetadata', 'MediaSession'],
  methods: () => ({
    'mediaSession.update': {
      capability: 'mediaSession',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const handle = getHandle<MediaHandle>(session, 'media', options?.handle);
        await webPlatformPlugin().mediaSessionUpdate({ id: handle.id, ...normalizeMediaUpdate(options) });
        return {};
      },
    },
  }),
  listeners: (_nativeKit, session, emit) => ({
    'mediaSession.actions': {
      capability: 'mediaSession',
      setup: async () => {
        requireSession({ app: session.app, session });
        const plugin = webPlatformPlugin();
        const id = crypto.randomUUID();
        const state: MediaHandle = { id };
        const handle = putHandle(session, 'media', state);
        const off = onPlatformEvent('mediaSession', id, (event) => {
          if (event.type !== 'action') return;
          const action = String(event.data?.action ?? '');
          if (!(MEDIA_SESSION_ACTIONS as readonly string[]).includes(action)) return;
          const seekTime = Number(event.data?.seekTime);
          const seekOffset = Number(event.data?.seekOffset);
          emit({ type: 'action', action, ...(Number.isFinite(seekTime) ? { seekTime } : {}), ...(Number.isFinite(seekOffset) ? { seekOffset } : {}) });
        });
        try { await plugin.mediaSessionStart({ id, sessionId: session.id, appName: String(session.app.manifest?.name ?? session.app.id).slice(0, 80) }); }
        catch (error) { off(); dropHandle(session, handle); throw error; }
        setTimeout(() => emit({ type: 'handle', handle }), 0);
        return { remove: async () => { off(); dropHandle(session, handle); if (!state.ended) { state.ended = true; await plugin.mediaSessionStop({ id }).catch(() => undefined); } } };
      },
    },
  }),
  shim: String.raw`
    {
      const real = navigator.mediaSession && typeof navigator.mediaSession.setActionHandler === 'function' ? navigator.mediaSession : null;
      const ACTIONS = ['play', 'pause', 'stop', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'seekto'];
      const ALL_ACTIONS = ACTIONS.concat(['skipad', 'togglemicrophone', 'togglecamera', 'hangup', 'previousslide', 'nextslide', 'enterpictureinpicture', 'voiceactivity']);
      const RealMetadata = typeof window.MediaMetadata === 'function' ? window.MediaMetadata : null;
      class MediaMetadata {
        constructor(init = {}) {
          if (init === null || typeof init !== 'object') init = {};
          this.title = init.title == null ? '' : String(init.title);
          this.artist = init.artist == null ? '' : String(init.artist);
          this.album = init.album == null ? '' : String(init.album);
          this.artwork = Array.isArray(init.artwork) ? init.artwork.map((image) => {
            if (!image || image.src == null) throw new TypeError("Failed to construct 'MediaMetadata': artwork src is required");
            return Object.freeze({ src: new URL(String(image.src), location.href).href, sizes: image.sizes == null ? '' : String(image.sizes), type: image.type == null ? '' : String(image.type) });
          }) : [];
        }
      }
      const handlers = new Map();
      let metadata = null;
      let playbackState = 'none';
      let position = null;
      let subscribing = null;
      let handle = null;
      let artworkCache = { src: '', data: '', type: '' };
      let pushTimer = null;
      const artworkOf = async (meta) => {
        const list = meta && Array.isArray(meta.artwork) ? meta.artwork : [];
        const image = list[list.length - 1];
        if (!image) return { data: '', type: '' };
        if (artworkCache.src === image.src) return artworkCache;
        try {
          const url = new URL(image.src, location.href);
          if (url.origin !== location.origin && url.protocol !== 'data:' && url.protocol !== 'blob:') return { data: '', type: '' };
          const response = await fetch(url.href);
          const blob = await response.blob();
          if (blob.size > 512 * 1024) return { data: '', type: '' };
          artworkCache = { src: image.src, data: bytesToB64(new Uint8Array(await blob.arrayBuffer())), type: blob.type || image.type || '' };
          return artworkCache;
        } catch { return { data: '', type: '' }; }
      };
      const push = () => {
        if (!handle) return;
        clearTimeout(pushTimer);
        pushTimer = setTimeout(async () => {
          const art = await artworkOf(metadata);
          const meta = metadata ? { title: metadata.title, artist: metadata.artist, album: metadata.album } : {};
          call('mediaSession.update', { handle, metadata: meta, artwork: art.data, artworkType: art.type, playbackState, position, actions: Array.from(handlers.keys()).filter((action) => ACTIONS.includes(action)) }).catch(() => {});
        }, 0);
      };
      const onEvent = (event) => {
        if (!event) return;
        if (event.type === 'handle') { handle = event.handle; push(); return; }
        if (event.type !== 'action') return;
        const handler = handlers.get(event.action);
        if (typeof handler !== 'function') return;
        const details = { action: event.action };
        if (event.seekTime !== undefined) details.seekTime = event.seekTime;
        if (event.seekOffset !== undefined) details.seekOffset = event.seekOffset;
        try { handler.call(session, details); } catch (error) { setTimeout(() => { throw error; }); }
      };
      const ensure = () => {
        if (subscribing || !isTop()) return;
        if (!metadata && playbackState === 'none' && handlers.size === 0) return;
        subscribing = Promise.resolve().then(() => kit().subscribe('mediaSession.actions', onEvent)).catch(() => { subscribing = null; handle = null; });
      };
      const mirror = (fn) => { if (real) { try { fn(real); } catch {} } };
      class MediaSession {
        constructor(key) { if (key !== MediaSession) throw new TypeError('Illegal constructor'); }
        get metadata() { return metadata; }
        set metadata(value) {
          if (value !== null && value !== undefined && typeof value !== 'object') throw new TypeError("Failed to set the 'metadata' property on 'MediaSession': The provided value is not of type 'MediaMetadata'.");
          metadata = value || null;
          mirror((r) => { r.metadata = metadata && RealMetadata && !(metadata instanceof RealMetadata) ? new RealMetadata({ title: metadata.title, artist: metadata.artist, album: metadata.album, artwork: metadata.artwork }) : metadata; });
          ensure(); push();
        }
        get playbackState() { return playbackState; }
        set playbackState(value) {
          const next = String(value);
          if (!['none', 'paused', 'playing'].includes(next)) return;
          playbackState = next;
          mirror((r) => { r.playbackState = next; });
          ensure(); push();
        }
        setActionHandler(action, handler) {
          if (arguments.length < 2) throw new TypeError("Failed to execute 'setActionHandler' on 'MediaSession': 2 arguments required.");
          const name = String(action);
          if (!ALL_ACTIONS.includes(name)) throw new TypeError("Failed to execute 'setActionHandler' on 'MediaSession': The provided value '" + name + "' is not a valid enum value of type MediaSessionAction.");
          if (handler !== null && typeof handler !== 'function') throw new TypeError("Failed to execute 'setActionHandler' on 'MediaSession': The callback provided as parameter 2 is not a function.");
          if (handler === null) handlers.delete(name); else handlers.set(name, handler);
          mirror((r) => r.setActionHandler(name, handler));
          ensure(); push();
        }
        setPositionState(state) {
          if (state === undefined || state === null || Object.keys(state).length === 0) { position = null; mirror((r) => r.setPositionState()); push(); return; }
          const duration = Number(state.duration);
          const rate = state.playbackRate === undefined ? 1 : Number(state.playbackRate);
          const at = state.position === undefined ? 0 : Number(state.position);
          if (state.duration === undefined || Number.isNaN(duration) || duration < 0) throw new TypeError("Failed to execute 'setPositionState' on 'MediaSession': The provided duration cannot be less than zero.");
          if (!Number.isFinite(at) || at < 0) throw new TypeError("Failed to execute 'setPositionState' on 'MediaSession': The provided position cannot be less than zero.");
          if (at > duration) throw new TypeError("Failed to execute 'setPositionState' on 'MediaSession': The provided position cannot be greater than the duration.");
          if (!Number.isFinite(rate) || rate === 0) throw new TypeError("Failed to execute 'setPositionState' on 'MediaSession': The provided playbackRate cannot be equal to zero.");
          position = { duration: Number.isFinite(duration) ? duration : 0, playbackRate: rate, position: at };
          mirror((r) => r.setPositionState(state));
          push();
        }
        setMicrophoneActive() {}
        setCameraActive() {}
      }
      const session = new MediaSession(MediaSession);
      if (!RealMetadata) define(window, 'MediaMetadata', MediaMetadata);
      if (!real) define(window, 'MediaSession', MediaSession);
      getter(Navigator.prototype, 'mediaSession', () => session);
      if (Object.prototype.hasOwnProperty.call(navigator, 'mediaSession')) getter(navigator, 'mediaSession', () => session);
    }`,
};
