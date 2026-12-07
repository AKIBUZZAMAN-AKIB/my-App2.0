/**
 * Item 2: Network Information API (navigator.connection, navigator.onLine, online/offline).
 *
 * Android WebView ships a real navigator.connection and real onLine/online/offline, so the
 * shim only installs where they are missing. Host side: one `networkInformation.change`
 * subscription that sends the current state at once and again on every change reported by
 * @capacitor/network. When the host has the NativeKitWebPlatform plugin, downlink comes from
 * NetworkCapabilities.getLinkDownstreamBandwidthKbps() (reported as `downlink`, Mbit/s rounded
 * to 25 kbit/s as the spec says) and saveData from the system Data
 * Saver (ConnectivityManager.getRestrictBackgroundStatus); nothing is invented otherwise.
 */
import { Capacitor } from '@capacitor/core';
import { NativeKitWebPlatform } from '@nativekit/isolated-browser';
import { requireSession, type WebApiFeature } from './types';

export type ConnectionInfo = {
  online: boolean;
  type: 'wifi' | 'cellular' | 'ethernet' | 'bluetooth' | 'none' | 'unknown';
  effectiveType?: 'slow-2g' | '2g' | '3g' | '4g';
  downlink?: number;
  rtt?: number;
  saveData: boolean;
};

const TYPES = new Set(['wifi', 'cellular', 'ethernet', 'bluetooth', 'none', 'unknown']);

/**
 * effectiveType only from what Android reports, never invented: wifi/ethernet -> `4g`,
 * no connection -> `slow-2g`, anything else (cellular of unknown generation, bluetooth,
 * unknown) -> undefined.
 */
export function effectiveTypeFor(type: string): ConnectionInfo['effectiveType'] {
  if (type === 'wifi' || type === 'ethernet') return '4g';
  if (type === 'none') return 'slow-2g';
  return undefined;
}

/** Normalizes @capacitor/network status (+ optional native details) to ConnectionInfo. */
export function connectionInfo(status: any, native?: any): ConnectionInfo {
  const online = status?.connected === true;
  let type = String(native?.type ?? status?.connectionType ?? 'unknown');
  if (!TYPES.has(type)) type = 'unknown';
  if (!online) type = 'none';
  const kbps = Number(native?.downlinkKbps);
  const info: ConnectionInfo = { online, type: type as ConnectionInfo['type'], saveData: native?.saveData === true };
  const effectiveType = effectiveTypeFor(type);
  if (effectiveType) info.effectiveType = effectiveType;
  // The spec rounds downlink to 25 kbit/s and reports it in Mbit/s.
  if (online && Number.isFinite(kbps) && kbps > 0) info.downlink = Math.round(kbps / 25) * 25 / 1000;
  if (!online) info.downlink = 0;
  return info;
}

async function readInfo(nativeKit: any): Promise<ConnectionInfo> {
  const status = await nativeKit.network.status();
  let native: any;
  if (Capacitor.isPluginAvailable('NativeKitWebPlatform')) {
    try { native = await NativeKitWebPlatform.networkInfo(); } catch { native = undefined; }
  }
  return connectionInfo(status, native);
}

export const networkInformationFeature: WebApiFeature = {
  id: 'networkInformation',
  shims: ['navigator.connection', 'navigator.onLine'],
  listeners: (nativeKit, session, emit) => ({
    'networkInformation.change': {
      capability: 'networkInformation',
      setup: async () => {
        requireSession({ app: session.app, session });
        let closed = false;
        let last = '';
        const send = async () => {
          if (closed) return;
          try {
            const info = await readInfo(nativeKit);
            const key = JSON.stringify(info);
            if (key !== last && !closed) { last = key; emit(info); }
          } catch { /* the next change tries again */ }
        };
        const handle = await nativeKit.network.onChange(() => { void send(); });
        // After the subscription id reached the page.
        setTimeout(() => { void send(); }, 0);
        return { remove: async () => { closed = true; await handle?.remove?.(); } };
      },
    },
  }),
  shim: String.raw`
    {
      const realConnection = 'connection' in navigator && navigator.connection;
      const realOnLine = typeof navigator.onLine === 'boolean';
      if (!realConnection || !realOnLine) {
        let state = null;
        let subscribing = null;
        let target = null;
        const ensure = () => {
          if (subscribing) return subscribing;
          subscribing = Promise.resolve().then(() => kit().subscribe('networkInformation.change', (info) => {
            const previous = state;
            state = info || null;
            if (!state) return;
            if (target && previous && (previous.type !== state.type || previous.effectiveType !== state.effectiveType || previous.downlink !== state.downlink || previous.saveData !== state.saveData)) fire(target, 'change');
            if (!realOnLine && previous && previous.online !== state.online) fire(window, state.online ? 'online' : 'offline');
          })).catch(() => { subscribing = null; });
          return subscribing;
        };
        if (!realConnection) {
          class NetworkInformation extends EventTarget {
            constructor() { super(); this.onchange = null; }
            get type() { ensure(); return state ? state.type : 'unknown'; }
            get effectiveType() { ensure(); return state ? state.effectiveType : undefined; }
            get downlink() { ensure(); return state ? state.downlink : undefined; }
            get downlinkMax() { return undefined; }
            get rtt() { ensure(); return state ? state.rtt : undefined; }
            get saveData() { ensure(); return state ? state.saveData === true : false; }
            addEventListener(type, listener, options) { ensure(); return super.addEventListener(type, listener, options); }
          }
          target = new NetworkInformation();
          let onchange = null;
          Object.defineProperty(target, 'onchange', { get: () => onchange, set: (value) => { onchange = typeof value === 'function' ? value : null; if (onchange) ensure(); }, configurable: true });
          define(window, 'NetworkInformation', NetworkInformation);
          getter(Navigator.prototype, 'connection', () => target);
        }
        if (!realOnLine) getter(Navigator.prototype, 'onLine', () => { ensure(); return state ? state.online : true; });
      }
    }`,
};
