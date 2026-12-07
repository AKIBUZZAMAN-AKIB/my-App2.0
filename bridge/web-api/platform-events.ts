/**
 * Events of the host NativeKitWebPlatform plugin. Every native event goes out as one
 * Capacitor event `webPlatformEvent` { channel, id, type, data }; a feature listens to its
 * own channel and request id only (the id is a random UUID host JS chose), so an event for
 * another request or session reaches nobody.
 */
import { Capacitor } from '@capacitor/core';
import { NativeKitWebPlatform } from '@nativekit/isolated-browser';

export type PlatformEvent = { channel: string; id: string; type: string; data?: any };
type Handler = (event: PlatformEvent) => void;

const handlers = new Map<string, Handler>();
let attached: Promise<unknown> | undefined;

function attach(): void {
  if (attached || !Capacitor.isPluginAvailable('NativeKitWebPlatform')) return;
  attached = Promise.resolve(NativeKitWebPlatform.addListener('webPlatformEvent', (event: PlatformEvent) => {
    const handler = handlers.get(`${event?.channel}\u0000${event?.id}`);
    if (handler) { try { handler(event); } catch { /* one request never breaks another */ } }
  })).catch(() => { attached = undefined; });
}

/** Listen to the events of one native request; returns the remover. */
export function onPlatformEvent(channel: string, id: string, handler: Handler): () => void {
  attach();
  const key = `${channel}\u0000${id}`;
  handlers.set(key, handler);
  return () => { if (handlers.get(key) === handler) handlers.delete(key); };
}

/** For tests: deliver an event as if the plugin sent it. */
export function dispatchPlatformEvent(event: PlatformEvent): void {
  handlers.get(`${event.channel}\u0000${event.id}`)?.(event);
}
