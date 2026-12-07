/**
 * Item 19: USB OTG serial as NativeKit.serial (NOT navigator.serial, see WEB_API_SHIM_SKIPPED):
 * requestPort({ filters }), getPorts(); SerialPort-shaped ports with open({ baudRate, ... }),
 * readable / writable streams, setSignals(), getInfo(), close(), forget().
 *
 * The HOST process (NativeKitWebPlatform, WebSerial.java) lists attached USB devices with a
 * CDC-ACM interface, shows the host chooser, asks Android's USB permission for the picked
 * device and drives it (SET_LINE_CODING, SET_CONTROL_LINE_STATE, bulk transfers). Only
 * CDC-ACM devices are supported (no FTDI / CP210x / CH340 vendor drivers). Each pick is a new
 * per-session port id; the device is unplugged -> the port's events end with `lost`.
 */
import { onPlatformEvent } from './platform-events';
import { dropHandle, exclusive, findHandles, getHandle, putHandle, requireSession, webApiError, webPlatformPlugin, type WebApiFeature, type WebApiSession } from './types';

type PortEntry = { nativeId: string; usbVendorId: number; usbProductId: number };

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_WRITE_B64 = 1_400_000; // ~1 MiB of bytes per broker message

export function normalizeSerialFilters(options: any): Array<{ usbVendorId?: number; usbProductId?: number }> {
  const raw = options?.filters;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw webApiError('TYPE', 'filters must be a list');
  return raw.slice(0, 32).map((filter: any) => {
    const out: { usbVendorId?: number; usbProductId?: number } = {};
    if (filter?.usbVendorId !== undefined) out.usbVendorId = id16(filter.usbVendorId, 'usbVendorId');
    if (filter?.usbProductId !== undefined) {
      if (out.usbVendorId === undefined) throw webApiError('TYPE', 'A filter containing a usbProductId must also specify a usbVendorId.');
      out.usbProductId = id16(filter.usbProductId, 'usbProductId');
    }
    if (Object.keys(out).length === 0) throw webApiError('TYPE', 'A filter must provide a property to filter by.');
    return out;
  });
}

function id16(value: unknown, what: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 0xffff) throw webApiError('TYPE', `${what} must be an unsigned 16-bit number`);
  return number;
}

/** SerialOptions as the spec validates them. */
export function normalizeSerialOptions(options: any): { baudRate: number; dataBits: number; stopBits: number; parity: 'none' | 'even' | 'odd'; bufferSize: number; flowControl: 'none' } {
  const baudRate = Number(options?.baudRate);
  if (!Number.isInteger(baudRate) || baudRate <= 0 || baudRate > 0x7fffffff) throw webApiError('TYPE', 'Requested baud rate must be greater than zero.');
  const dataBits = options?.dataBits === undefined ? 8 : Number(options.dataBits);
  if (dataBits !== 7 && dataBits !== 8) throw webApiError('TYPE', 'Requested number of data bits must be 7 or 8.');
  const stopBits = options?.stopBits === undefined ? 1 : Number(options.stopBits);
  if (stopBits !== 1 && stopBits !== 2) throw webApiError('TYPE', 'Requested number of stop bits must be 1 or 2.');
  const parity = options?.parity === undefined ? 'none' : options.parity;
  if (parity !== 'none' && parity !== 'even' && parity !== 'odd') throw webApiError('TYPE', 'Requested parity must be none, even or odd.');
  const bufferSize = options?.bufferSize === undefined ? 255 : Number(options.bufferSize);
  if (!Number.isInteger(bufferSize) || bufferSize <= 0 || bufferSize > 16 * 1024 * 1024) throw webApiError('TYPE', 'Requested buffer size must be greater than zero and at most 16 MiB.');
  if (options?.flowControl !== undefined && options.flowControl !== 'none') throw webApiError('NOT_SUPPORTED', 'Hardware flow control is not supported for USB CDC-ACM ports.');
  return { baudRate, dataBits, stopBits, parity, bufferSize, flowControl: 'none' };
}

function port(session: WebApiSession, handle: unknown): PortEntry { return getHandle<PortEntry>(session, 'serialPort', handle); }
function info(entry: PortEntry) { return { usbVendorId: entry.usbVendorId, usbProductId: entry.usbProductId }; }

export const serialFeature: WebApiFeature = {
  id: 'serial',
  shims: ['NativeKit.serial'],
  longMethods: ['serial.requestPort'],
  methods: () => ({
    'serial.requestPort': {
      capability: 'serial',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const filters = normalizeSerialFilters(options);
        return exclusive(session, 'serial chooser', async () => {
          const picked: any = await webPlatformPlugin().serialRequestPort({
            sessionId: session.id,
            appName: String(session.app.manifest?.name ?? context.app.manifest?.name ?? 'This app').slice(0, 80),
            filters,
          });
          if (typeof picked?.portId !== 'string') throw webApiError('NOT_FOUND', 'No port selected by the user.');
          const entry: PortEntry = { nativeId: picked.portId, usbVendorId: id16(picked.usbVendorId ?? 0, 'usbVendorId'), usbProductId: id16(picked.usbProductId ?? 0, 'usbProductId') };
          return { handle: putHandle(session, 'serialPort', entry), ...info(entry) };
        });
      },
    },
    'serial.getPorts': {
      capability: 'serial',
      run: async (context) => {
        const session = requireSession(context);
        return { ports: findHandles<PortEntry>(session, 'serialPort').map(([handle, entry]) => ({ handle, ...info(entry) })) };
      },
    },
    'serial.getInfo': {
      capability: 'serial',
      run: async (context, [options]) => info(port(requireSession(context), options?.handle)),
    },
    'serial.open': {
      capability: 'serial',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = port(session, options?.handle);
        const settings = normalizeSerialOptions(options?.options);
        await webPlatformPlugin().serialOpen({ sessionId: session.id, portId: entry.nativeId, ...settings });
        return {};
      },
    },
    'serial.write': {
      capability: 'serial',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = port(session, options?.handle);
        const data = options?.data;
        if (typeof data !== 'string' || !B64.test(data)) throw webApiError('TYPE', 'data must be bytes');
        if (data.length > MAX_WRITE_B64) throw webApiError('QUOTA', 'Write at most 1 MiB at a time');
        const result: any = await webPlatformPlugin().serialWrite({ sessionId: session.id, portId: entry.nativeId, data });
        return { written: Number(result?.written ?? 0) };
      },
    },
    'serial.setSignals': {
      capability: 'serial',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = port(session, options?.handle);
        const signals: Record<string, boolean> = {};
        for (const key of ['dataTerminalReady', 'requestToSend', 'break']) if (options?.signals?.[key] !== undefined) signals[key] = options.signals[key] === true;
        if (Object.keys(signals).length === 0) throw webApiError('TYPE', 'Signals dictionary must contain at least one member.');
        await webPlatformPlugin().serialSetSignals({ sessionId: session.id, portId: entry.nativeId, ...signals });
        return {};
      },
    },
    'serial.close': {
      capability: 'serial',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = port(session, options?.handle);
        await webPlatformPlugin().serialClose({ sessionId: session.id, portId: entry.nativeId });
        return {};
      },
    },
    'serial.forget': {
      capability: 'serial',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = port(session, options?.handle);
        try { await webPlatformPlugin().serialForget({ sessionId: session.id, portId: entry.nativeId }); } finally { dropHandle(session, options?.handle); }
        return {};
      },
    },
  }),
  listeners: (_nativeKit, session, emit, options) => ({
    'serial.data': {
      capability: 'serial',
      setup: () => {
        const entry = port(session, options?.handle);
        const remove = onPlatformEvent('serial', entry.nativeId, (event) => {
          if (event.type === 'data' && typeof event.data?.data === 'string') emit({ type: 'data', data: event.data.data });
          else if (event.type === 'lost') emit({ type: 'lost' });
          else if (event.type === 'error') emit({ type: 'error', message: String(event.data?.message ?? 'Read error').slice(0, 200) });
        });
        return { remove };
      },
    },
  }),
  release: async (session) => {
    for (const [id] of findHandles(session, 'serialPort')) dropHandle(session, id);
  },
  shim: String.raw`
    {
      const hasStreams = typeof ReadableStream === 'function' && typeof WritableStream === 'function';
      class SerialPort extends EventTarget {
        constructor(wire) {
          super();
          this._handle = wire.handle;
          this._info = Object.freeze({ usbVendorId: wire.usbVendorId, usbProductId: wire.usbProductId });
          this._open = false;
          this._readable = null;
          this._writable = null;
          this._controller = null;
          this._subscription = null;
          this.onconnect = null;
          this.ondisconnect = null;
        }
        get readable() {
          if (!this._open || !hasStreams) return null;
          if (!this._readable) {
            this._readable = new ReadableStream({
              start: (controller) => { this._controller = controller; },
              cancel: () => { this._controller = null; this._readable = null; },
            });
          }
          return this._readable;
        }
        get writable() {
          if (!this._open || !hasStreams) return null;
          if (!this._writable) {
            this._writable = new WritableStream({
              write: async (chunk) => {
                const bytes = await toBytes(chunk);
                for (let offset = 0; offset < bytes.byteLength; offset += 1048576) {
                  await callDom('serial.write', [{ handle: this._handle, data: bytesToB64(bytes.subarray(offset, offset + 1048576)) }], 'NetworkError');
                }
              },
              close: () => { this._writable = null; },
              abort: () => { this._writable = null; },
            });
          }
          return this._writable;
        }
        get connected() { return this._handle !== null; }
        getInfo() { return Object.assign({}, this._info); }
        async open(options) {
          if (this._handle === null) throw dom('InvalidStateError', 'The port was forgotten.');
          if (this._open) throw dom('InvalidStateError', 'The port is already open.');
          if (!options || typeof options !== 'object') throw new TypeError("Failed to execute 'open' on 'SerialPort': required member baudRate is undefined.");
          await this._listen();
          await callDom('serial.open', [{ handle: this._handle, options }], 'NetworkError');
          this._open = true;
        }
        _listen() {
          if (!this._subscription) {
            this._subscription = kit().subscribe('serial.data', (event) => {
              if (!event) return;
              if (event.type === 'data') { if (this._controller) { try { this._controller.enqueue(b64ToBytes(event.data)); } catch {} } }
              else if (event.type === 'error') { this._fail(dom('NetworkError', event.message || 'The device has been lost.')); }
              else if (event.type === 'lost') { this._fail(dom('NetworkError', 'The device has been lost.')); fire(this, 'disconnect', { bubbles: true }); }
            }, { handle: this._handle }).catch((error) => { this._subscription = null; throw toDom(error, 'NetworkError'); });
          }
          return this._subscription;
        }
        _fail(error) {
          const controller = this._controller;
          this._controller = null;
          this._readable = null;
          this._writable = null;
          this._open = false;
          if (controller) { try { controller.error(error); } catch {} }
        }
        async setSignals(signals) {
          if (!this._open) throw dom('InvalidStateError', 'The port is closed.');
          await callDom('serial.setSignals', [{ handle: this._handle, signals: signals || {} }], 'NetworkError');
        }
        async getSignals() {
          if (!this._open) throw dom('InvalidStateError', 'The port is closed.');
          throw dom('NotSupportedError', 'Reading the input signals is not supported for USB CDC-ACM ports.');
        }
        async close() {
          if (!this._open) throw dom('InvalidStateError', 'The port is already closed.');
          const controller = this._controller;
          this._controller = null;
          this._readable = null;
          this._writable = null;
          this._open = false;
          if (controller) { try { controller.close(); } catch {} }
          await callDom('serial.close', [{ handle: this._handle }], 'NetworkError');
        }
        async forget() {
          if (this._handle === null) return;
          const handle = this._handle;
          const subscription = this._subscription;
          this._fail(dom('NetworkError', 'The port was forgotten.'));
          this._subscription = null;
          this._handle = null;
          const index = known.indexOf(this);
          if (index >= 0) known.splice(index, 1);
          await callDom('serial.forget', [{ handle }], 'NetworkError').catch(() => {});
          if (subscription) subscription.then((s) => s && s.remove()).catch(() => {});
        }
      }
      const known = [];
      const portOf = (wire) => {
        const existing = known.find((p) => p._handle === wire.handle);
        if (existing) return existing;
        const created = new SerialPort(wire);
        known.push(created);
        return created;
      };
      const serial = kit().serial || (kit().serial = {});
      serial.requestPort = async (options) => {
        if (!isTop()) throw dom('SecurityError', 'requestPort() called from a cross-origin iframe.');
        requireActivation('requestPort()');
        return portOf(await callDom('serial.requestPort', [options || {}], 'NotFoundError'));
      };
      serial.getPorts = async () => {
        const result = await callDom('serial.getPorts', [], 'SecurityError');
        return ((result && result.ports) || []).map(portOf);
      };
      define(window, 'NativeKitSerialPort', SerialPort);
    }
`,
};
