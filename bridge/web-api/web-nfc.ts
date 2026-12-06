/**
 * Item 18: Web NFC (NDEFReader, NDEFMessage, NDEFRecord, NDEFReadingEvent).
 *
 * Reader mode needs the foreground activity, so the slot process runs it
 * (NfcAdapter.enableReaderMode, slot controls `nfc.*`); readings come back as the slot events
 * `nfc.reading` / `nfc.readingerror`. Host side: `nfc.scan` (entry event, trusted prompt),
 * `nfc.write` and `nfc.makeReadOnly` (entries, wait for a tag), `nfc.cancel` (AbortSignal).
 */
import { onSlotEvent, requireSession, slotControl, webApiError, type WebApiEmit, type WebApiFeature } from './types';

const scanListeners = new Map<string, Set<WebApiEmit>>();
const MAX_RECORDS = 32;
const MAX_MESSAGE_BYTES = 32 * 1024;

for (const event of ['nfc.reading', 'nfc.readingerror']) {
  onSlotEvent(event, (sessionId, data) => {
    for (const emit of scanListeners.get(sessionId) ?? []) {
      emit(event === 'nfc.reading'
        ? { type: 'reading', serialNumber: String(data?.serialNumber ?? ''), records: Array.isArray(data?.records) ? data.records.slice(0, MAX_RECORDS) : [] }
        : { type: 'readingerror' });
    }
  });
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Host-side check of the records the page built (the slot builds the NDEF message from them). */
export function normalizeNdefRecords(records: unknown): Array<Record<string, string>> {
  if (!Array.isArray(records) || records.length === 0 || records.length > MAX_RECORDS) throw webApiError('TYPE', 'An NDEF message needs 1 to 32 records');
  let total = 0;
  return records.map((record: any) => {
    const recordType = String(record?.recordType ?? '');
    const data = String(record?.data ?? '');
    if (!B64.test(data)) throw webApiError('TYPE', 'Invalid record data');
    total += data.length;
    if (total > MAX_MESSAGE_BYTES * 4 / 3 + 4) throw webApiError('TYPE', 'The NDEF message is too large');
    const known = ['empty', 'text', 'url', 'absolute-url', 'mime', 'unknown'].includes(recordType);
    if (!known && !/^:[\x21-\x7e]{1,255}$/.test(recordType) && !/^[a-z0-9.-]+:[\x21-\x7e]{1,255}$/i.test(recordType)) throw webApiError('TYPE', `Invalid recordType: ${recordType}`);
    const out: Record<string, string> = { recordType, data };
    if (record?.mediaType) out.mediaType = String(record.mediaType).slice(0, 255);
    if (record?.id) out.id = String(record.id).slice(0, 255);
    if (recordType === 'text') {
      out.encoding = ['utf-16', 'utf-16be', 'utf-16le'].includes(record?.encoding) ? 'utf-16' : 'utf-8';
      out.lang = String(record?.lang || 'en').slice(0, 63);
    }
    return out;
  });
}

export const webNfcFeature: WebApiFeature = {
  id: 'nfc',
  shims: ['NDEFReader', 'NDEFMessage', 'NDEFRecord', 'NDEFReadingEvent'],
  longMethods: ['nfc.write', 'nfc.makeReadOnly'],
  methods: () => ({
    'nfc.write': {
      capability: 'nfc',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const records = normalizeNdefRecords(options?.records);
        return slotControl(session, 'nfc.write', { records, overwrite: options?.overwrite !== false });
      },
    },
    'nfc.makeReadOnly': {
      capability: 'nfc',
      run: async (context) => slotControl(requireSession(context), 'nfc.makeReadOnly'),
    },
    'nfc.cancel': {
      capability: 'nfc',
      run: async (context) => { await slotControl(requireSession(context), 'nfc.cancel').catch(() => undefined); return {}; },
    },
  }),
  listeners: (_nativeKit, session, emit) => ({
    'nfc.scan': {
      capability: 'nfc',
      setup: async () => {
        await slotControl(session, 'nfc.scanStart');
        const set = scanListeners.get(session.id) ?? new Set<WebApiEmit>();
        set.add(emit);
        scanListeners.set(session.id, set);
        return {
          remove: async () => {
            set.delete(emit);
            if (set.size) return;
            scanListeners.delete(session.id);
            await slotControl(session, 'nfc.scanStop').catch(() => undefined);
          },
        };
      },
    },
  }),
  release: (session) => { scanListeners.delete(session.id); },
  shim: String.raw`
    if (typeof window.NDEFReader !== 'function') {
      permission('nfc', 'nfc', 'events.nfc.scan');
      const utf8 = new TextEncoder();
      const bufferOf = (data) => {
        if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
        if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        return null;
      };
      const docLang = () => (document.documentElement && document.documentElement.lang) || 'en';
      // NDEFRecordInit -> { recordType, mediaType, id, data (base64), encoding, lang } for the host.
      const recordWire = (init) => {
        if (!init || typeof init !== 'object' || init.recordType == null) throw new TypeError("Failed to execute 'write' on 'NDEFReader': recordType is required.");
        const type = String(init.recordType);
        const out = { recordType: type };
        if (init.id != null) out.id = String(init.id);
        const data = init.data;
        if (type === 'empty') {
          if (data !== undefined || init.mediaType !== undefined) throw new TypeError('An empty record cannot have data or a mediaType');
          out.data = '';
        } else if (type === 'text') {
          if (typeof data === 'string') { out.data = bytesToB64(utf8.encode(data)); out.encoding = 'utf-8'; }
          else { const bytes = bufferOf(data); if (!bytes) throw new TypeError('A text record needs a string or BufferSource'); out.data = bytesToB64(bytes); out.encoding = init.encoding ? String(init.encoding).toLowerCase() : 'utf-8'; if (!['utf-8', 'utf-16', 'utf-16be', 'utf-16le'].includes(out.encoding)) throw new TypeError('Invalid text encoding'); }
          out.lang = init.lang != null ? String(init.lang) : docLang();
          if (init.mediaType !== undefined) throw new TypeError('A text record cannot have a mediaType');
        } else if (type === 'url' || type === 'absolute-url') {
          if (typeof data !== 'string') throw new TypeError('A URL record needs a string');
          let parsed;
          try { parsed = new URL(data, type === 'url' ? location.href : undefined); } catch { throw new SyntaxError('Invalid URL: ' + data); }
          out.data = bytesToB64(utf8.encode(parsed.href));
        } else if (type === 'mime') {
          const bytes = bufferOf(data);
          if (!bytes) throw new TypeError('A mime record needs a BufferSource');
          out.data = bytesToB64(bytes);
          out.mediaType = init.mediaType ? String(init.mediaType) : 'application/octet-stream';
        } else if (type === 'unknown' || type.includes(':')) {
          const bytes = bufferOf(data);
          if (!bytes) throw new TypeError('This record type needs a BufferSource');
          out.data = bytesToB64(bytes);
        } else {
          throw new TypeError("Invalid NDEF record type '" + type + "'");
        }
        return out;
      };
      const messageWire = (message) => {
        if (typeof message === 'string') return [recordWire({ recordType: 'text', data: message })];
        const bytes = bufferOf(message);
        if (bytes) return [recordWire({ recordType: 'mime', data: bytes })];
        if (!message || typeof message !== 'object' || !message.records || typeof message.records[Symbol.iterator] !== 'function') throw new TypeError("Failed to execute 'write' on 'NDEFReader': The provided value is not of type '(DOMString or BufferSource or NDEFMessageInit)'.");
        const records = Array.from(message.records);
        if (!records.length) throw new TypeError('An NDEF message needs at least one record');
        return records.map((record) => record instanceof NDEFRecord ? recordWire({ recordType: record.recordType, mediaType: record.mediaType || undefined, id: record.id || undefined, encoding: record.encoding || undefined, lang: record.lang || undefined, data: record.recordType === 'url' || record.recordType === 'absolute-url' ? new TextDecoder().decode(record.data) : record.recordType === 'empty' ? undefined : record.data }) : recordWire(record));
      };
      class NDEFRecord {
        constructor(init) {
          if (!init || typeof init !== 'object' || init.recordType == null) throw new TypeError("Failed to construct 'NDEFRecord': recordType is required.");
          const wire = init.__wire || recordWire(init);
          define(this, 'recordType', wire.recordType);
          define(this, 'mediaType', wire.mediaType == null ? null : wire.mediaType);
          define(this, 'id', wire.id == null ? null : wire.id);
          define(this, 'encoding', wire.recordType === 'text' ? (wire.encoding || 'utf-8') : null);
          define(this, 'lang', wire.recordType === 'text' ? (wire.lang || null) : null);
          const bytes = b64ToBytes(wire.data || '');
          define(this, 'data', wire.recordType === 'empty' ? null : new DataView(bytes.buffer));
        }
        toRecords() { return null; }
      }
      class NDEFMessage {
        constructor(init) {
          const wires = init && init.__wires ? init.__wires : messageWire(init);
          define(this, 'records', Object.freeze(wires.map((wire) => new NDEFRecord({ recordType: wire.recordType, __wire: wire }))));
        }
      }
      class NDEFReadingEvent extends Event {
        constructor(type, init) {
          super(type, init);
          if (!init || init.message == null) throw new TypeError("Failed to construct 'NDEFReadingEvent': required member message is undefined.");
          define(this, 'serialNumber', init.serialNumber == null ? '' : String(init.serialNumber));
          define(this, 'message', init.message instanceof NDEFMessage ? init.message : new NDEFMessage(init.message));
        }
      }
      const withSignal = (signal, run, onAbort) => new Promise((resolve, reject) => {
        if (signal && signal.aborted) { reject(abortReason(signal)); return; }
        let done = false;
        const abort = () => { if (done) return; done = true; onAbort(); reject(abortReason(signal)); };
        if (signal) signal.addEventListener('abort', abort, { once: true });
        run().then((value) => { if (done) return; done = true; if (signal) signal.removeEventListener('abort', abort); resolve(value); }, (error) => { if (done) return; done = true; if (signal) signal.removeEventListener('abort', abort); reject(error); });
      });
      const gate = async (api) => {
        if (!isTop()) throw dom('NotAllowedError', 'Web NFC is only available to the top-level document');
        if (hidden()) throw dom('NotAllowedError', 'The document is not visible');
        if ((await permissionState('nfc', 'events.nfc.scan')) === 'prompt') requireActivation(api);
      };
      class NDEFReader extends EventTarget {
        constructor() { super(); this.onreading = null; this.onreadingerror = null; this.__scan = null; }
        scan(options = {}) {
          const signal = options && options.signal;
          return withSignal(signal, async () => {
            await gate('NDEFReader.scan()');
            if (this.__scan) throw dom('InvalidStateError', 'A scan is already in progress');
            const pending = {};
            this.__scan = pending;
            try {
              const subscription = await kit().subscribe('nfc.scan', (event) => {
                if (this.__scan !== pending || !event) return;
                if (event.type === 'reading') {
                  const wires = (event.records || []).map((record) => ({ ...record, data: record.data || '' }));
                  fire(this, 'reading', { serialNumber: event.serialNumber, message: new NDEFMessage({ __wires: wires }) }, NDEFReadingEvent);
                } else fire(this, 'readingerror');
              });
              pending.subscription = subscription;
              if (this.__scan !== pending) subscription.remove();
              else if (signal) signal.addEventListener('abort', () => { if (this.__scan === pending) { this.__scan = null; subscription.remove(); } }, { once: true });
            } catch (error) { if (this.__scan === pending) this.__scan = null; throw toDom(error, 'NotReadableError'); }
          }, () => { const pending = this.__scan; this.__scan = null; if (pending && pending.subscription) pending.subscription.remove(); });
        }
        write(message, options = {}) {
          const signal = options && options.signal;
          return withSignal(signal, async () => {
            const records = messageWire(message);
            await gate('NDEFReader.write()');
            await callDom('nfc.write', [{ records, overwrite: !options || options.overwrite !== false }], 'NetworkError');
          }, () => { call('nfc.cancel').catch(() => {}); });
        }
        makeReadOnly(options = {}) {
          const signal = options && options.signal;
          return withSignal(signal, async () => {
            await gate('NDEFReader.makeReadOnly()');
            await callDom('nfc.makeReadOnly', [], 'NetworkError');
          }, () => { call('nfc.cancel').catch(() => {}); });
        }
      }
      define(window, 'NDEFReader', NDEFReader);
      define(window, 'NDEFMessage', NDEFMessage);
      define(window, 'NDEFRecord', NDEFRecord);
      define(window, 'NDEFReadingEvent', NDEFReadingEvent);
    }`,
};
