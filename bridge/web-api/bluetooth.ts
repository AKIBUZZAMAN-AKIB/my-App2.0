/**
 * Item 17: Web Bluetooth (navigator.bluetooth: requestDevice, getAvailability, getDevices;
 * BluetoothDevice.gatt connect/disconnect, getPrimaryService(s), getCharacteristic(s),
 * readValue, writeValue(WithResponse|WithoutResponse), start/stopNotifications;
 * BluetoothDevice.forget()).
 *
 * The scan and the device chooser run in the HOST process (NativeKitWebPlatform, WebBluetooth.java):
 * the mini app never sees nearby devices, only the one the user picked. Each pick is a new
 * per-session device id, so a device picked in one session is unknown to every other.
 * Host JS keeps the services the user granted with the pick (filters' services plus
 * optionalServices; acceptAllDevices grants only optionalServices) and applies the Web
 * Bluetooth GATT blocklist before anything reaches the native GATT client.
 */
import { onPlatformEvent } from './platform-events';
import { dropHandle, exclusive, findHandles, getHandle, putHandle, requireSession, webApiError, webPlatformPlugin, type WebApiFeature, type WebApiSession } from './types';

const BASE_UUID_SUFFIX = '-0000-1000-8000-00805f9b34fb';
const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Assigned-number names the spec's BluetoothUUID.getService/getCharacteristic/getDescriptor accept (common subset). */
export const BLUETOOTH_SERVICE_NAMES: Readonly<Record<string, number>> = Object.freeze({
  generic_access: 0x1800, generic_attribute: 0x1801, immediate_alert: 0x1802, link_loss: 0x1803, tx_power: 0x1804,
  current_time: 0x1805, reference_time_update: 0x1806, next_dst_change: 0x1807, glucose: 0x1808, health_thermometer: 0x1809,
  device_information: 0x180a, heart_rate: 0x180d, phone_alert_status: 0x180e, battery_service: 0x180f, blood_pressure: 0x1810,
  alert_notification: 0x1811, human_interface_device: 0x1812, scan_parameters: 0x1813, running_speed_and_cadence: 0x1814,
  automation_io: 0x1815, cycling_speed_and_cadence: 0x1816, cycling_power: 0x1818, location_and_navigation: 0x1819,
  environmental_sensing: 0x181a, body_composition: 0x181b, user_data: 0x181c, weight_scale: 0x181d, bond_management: 0x181e,
  continuous_glucose_monitoring: 0x181f, internet_protocol_support: 0x1820, indoor_positioning: 0x1821, pulse_oximeter: 0x1822,
  http_proxy: 0x1823, transport_discovery: 0x1824, object_transfer: 0x1825, fitness_machine: 0x1826,
});

export const BLUETOOTH_CHARACTERISTIC_NAMES: Readonly<Record<string, number>> = Object.freeze({
  'gap.device_name': 0x2a00, 'gap.appearance': 0x2a01, 'gap.peripheral_privacy_flag': 0x2a02, 'gap.reconnection_address': 0x2a03,
  'gap.peripheral_preferred_connection_parameters': 0x2a04, 'gatt.service_changed': 0x2a05, alert_level: 0x2a06, tx_power_level: 0x2a07,
  date_time: 0x2a08, day_of_week: 0x2a09, day_date_time: 0x2a0a, battery_level: 0x2a19, system_id: 0x2a23, model_number_string: 0x2a24,
  serial_number_string: 0x2a25, firmware_revision_string: 0x2a26, hardware_revision_string: 0x2a27, software_revision_string: 0x2a28,
  manufacturer_name_string: 0x2a29, pnp_id: 0x2a50, temperature_measurement: 0x2a1c, temperature_type: 0x2a1d,
  intermediate_temperature: 0x2a1e, heart_rate_measurement: 0x2a37, body_sensor_location: 0x2a38, heart_rate_control_point: 0x2a39,
  blood_pressure_measurement: 0x2a35, glucose_measurement: 0x2a18, csc_measurement: 0x2a5b, csc_feature: 0x2a5c,
  rsc_measurement: 0x2a53, rsc_feature: 0x2a54, sensor_location: 0x2a5d, cycling_power_measurement: 0x2a63,
  cycling_power_feature: 0x2a65, weight_measurement: 0x2a9d, temperature: 0x2a6e, humidity: 0x2a6f, pressure: 0x2a6d,
  current_time: 0x2a2b, local_time_information: 0x2a0f,
});

export const BLUETOOTH_DESCRIPTOR_NAMES: Readonly<Record<string, number>> = Object.freeze({
  'gatt.characteristic_extended_properties': 0x2900, 'gatt.characteristic_user_description': 0x2901,
  'gatt.client_characteristic_configuration': 0x2902, 'gatt.server_characteristic_configuration': 0x2903,
  'gatt.characteristic_presentation_format': 0x2904, 'gatt.characteristic_aggregate_format': 0x2905,
});

/**
 * The Web Bluetooth GATT blocklist (WebBluetoothCG gatt_blocklist.txt): `exclude` UUIDs are never
 * reachable; `exclude-writes` ones can be read but not written.
 */
export const BLUETOOTH_BLOCKLIST: Readonly<Record<string, 'exclude' | 'exclude-reads' | 'exclude-writes'>> = Object.freeze({
  '00001812-0000-1000-8000-00805f9b34fb': 'exclude', // Human Interface Device
  '00001530-1212-efde-1523-785feabcd123': 'exclude', // Nordic Device Firmware Update
  'f000ffc0-0451-4000-b000-000000000000': 'exclude', // TI Over-the-Air Download
  '00060000-0000-1000-8000-00805f9b34fb': 'exclude', // Dialog Semiconductor SUOTA
  '0000fffd-0000-1000-8000-00805f9b34fb': 'exclude', // FIDO U2F
  '0000fff9-0000-1000-8000-00805f9b34fb': 'exclude', // FIDO
  '0000fde2-0000-1000-8000-00805f9b34fb': 'exclude', // Google (FIDO / Fast Pair)
  '00002a02-0000-1000-8000-00805f9b34fb': 'exclude-writes', // Peripheral Privacy Flag
  '00002a03-0000-1000-8000-00805f9b34fb': 'exclude', // Reconnection Address
  '00002a25-0000-1000-8000-00805f9b34fb': 'exclude', // Serial Number String
  '00002902-0000-1000-8000-00805f9b34fb': 'exclude-writes', // Client Characteristic Configuration (use start/stopNotifications)
  '00002903-0000-1000-8000-00805f9b34fb': 'exclude-writes', // Server Characteristic Configuration
});

export function blocklisted(uuid: string, kind: 'any' | 'reads' | 'writes' = 'any'): boolean {
  const entry = BLUETOOTH_BLOCKLIST[uuid];
  if (!entry) return false;
  if (entry === 'exclude') return true;
  return kind === 'reads' ? entry === 'exclude-reads' : kind === 'writes' ? entry === 'exclude-writes' : false;
}

/** BluetoothUUID.canonicalUUID / getService / getCharacteristic / getDescriptor. */
export function resolveBluetoothUuid(value: unknown, table: Readonly<Record<string, number>> = BLUETOOTH_SERVICE_NAMES): string {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw webApiError('TYPE', 'Invalid Bluetooth UUID alias');
    return `${value.toString(16).padStart(8, '0')}${BASE_UUID_SUFFIX}`;
  }
  if (typeof value !== 'string') throw webApiError('TYPE', 'Invalid Bluetooth UUID');
  if (FULL_UUID.test(value)) return value;
  if (Object.prototype.hasOwnProperty.call(table, value)) return resolveBluetoothUuid(table[value]);
  throw webApiError('TYPE', `Invalid Service name: '${value.slice(0, 64)}'. It must be a valid UUID alias (e.g. 0x1234), UUID (lowercase hex characters e.g. '00001234-0000-1000-8000-00805f9b34fb'), or recognized standard name`);
}

export type BluetoothWireFilter = {
  services?: string[]; name?: string; namePrefix?: string;
  manufacturerData?: Array<{ companyIdentifier: number; dataPrefix?: string; mask?: string }>;
  serviceData?: Array<{ service: string; dataPrefix?: string; mask?: string }>;
};

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
function prefix(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > 4096 || !B64.test(value)) throw webApiError('TYPE', `${what} must be bytes`);
  return value;
}

function nameString(value: unknown, what: string): string {
  if (typeof value !== 'string') throw webApiError('TYPE', `${what} must be a string`);
  if (new TextEncoder().encode(value).length > 248) throw webApiError('TYPE', `${what} is longer than 248 bytes`);
  return value;
}

/** requestDevice() options as the spec validates them, with UUIDs resolved and the blocklist applied. */
export function normalizeRequestDeviceOptions(options: any): { filters: BluetoothWireFilter[]; acceptAllDevices: boolean; optionalServices: string[]; allowed: string[] } {
  const opts = options && typeof options === 'object' ? options : {};
  const acceptAll = opts.acceptAllDevices === true;
  const hasFilters = opts.filters !== undefined;
  if (acceptAll === hasFilters) throw webApiError('TYPE', "Either 'filters' should be present or 'acceptAllDevices' should be true, but not both.");
  const optionalServices = (Array.isArray(opts.optionalServices) ? opts.optionalServices : opts.optionalServices === undefined ? [] : (() => { throw webApiError('TYPE', 'optionalServices must be a list'); })())
    .slice(0, 64).map((service: unknown) => resolveBluetoothUuid(service)).filter((uuid: string) => !blocklisted(uuid));
  const filters: BluetoothWireFilter[] = [];
  const granted = new Set<string>(optionalServices);
  if (hasFilters) {
    if (!Array.isArray(opts.filters) || opts.filters.length === 0) throw webApiError('TYPE', "'filters' member must be non-empty to find any devices.");
    for (const raw of opts.filters.slice(0, 32)) {
      const filter: BluetoothWireFilter = {};
      if (!raw || typeof raw !== 'object') throw webApiError('TYPE', 'A filter must be an object');
      if (raw.services !== undefined) {
        if (!Array.isArray(raw.services) || raw.services.length === 0) throw webApiError('TYPE', "'services', if present, must contain at least one service.");
        filter.services = raw.services.slice(0, 32).map((service: unknown) => resolveBluetoothUuid(service));
        for (const uuid of filter.services!) if (blocklisted(uuid)) throw webApiError('SECURITY', `requestDevice() called with a filter containing a blocklisted UUID. ${uuid}`);
        for (const uuid of filter.services!) granted.add(uuid);
      }
      if (raw.name !== undefined) filter.name = nameString(raw.name, 'Filter name');
      if (raw.namePrefix !== undefined) {
        filter.namePrefix = nameString(raw.namePrefix, 'Filter namePrefix');
        if (!filter.namePrefix) throw webApiError('TYPE', "'namePrefix', if present, must be non-empty.");
      }
      if (raw.manufacturerData !== undefined) {
        if (!Array.isArray(raw.manufacturerData) || raw.manufacturerData.length === 0) throw webApiError('TYPE', "'manufacturerData', if present, must be non-empty to filter devices.");
        filter.manufacturerData = raw.manufacturerData.slice(0, 16).map((entry: any) => {
          const companyIdentifier = Number(entry?.companyIdentifier);
          if (!Number.isInteger(companyIdentifier) || companyIdentifier < 0 || companyIdentifier > 0xffff) throw webApiError('TYPE', 'companyIdentifier must be a 16-bit number');
          const dataPrefix = prefix(entry?.dataPrefix, 'dataPrefix'); const mask = prefix(entry?.mask, 'mask');
          return { companyIdentifier, ...(dataPrefix ? { dataPrefix } : {}), ...(mask ? { mask } : {}) };
        });
      }
      if (raw.serviceData !== undefined) {
        if (!Array.isArray(raw.serviceData) || raw.serviceData.length === 0) throw webApiError('TYPE', "'serviceData', if present, must be non-empty to filter devices.");
        filter.serviceData = raw.serviceData.slice(0, 16).map((entry: any) => {
          const service = resolveBluetoothUuid(entry?.service);
          if (blocklisted(service)) throw webApiError('SECURITY', `requestDevice() called with a filter containing a blocklisted UUID. ${service}`);
          const dataPrefix = prefix(entry?.dataPrefix, 'dataPrefix'); const mask = prefix(entry?.mask, 'mask');
          return { service, ...(dataPrefix ? { dataPrefix } : {}), ...(mask ? { mask } : {}) };
        });
      }
      if (Object.keys(filter).length === 0) throw webApiError('TYPE', 'A filter must restrict the devices in some way.');
      filters.push(filter);
    }
  }
  return { filters, acceptAllDevices: acceptAll, optionalServices, allowed: Array.from(granted) };
}

type DeviceEntry = { nativeId: string; name: string; allowed: Set<string> };

const SERVICE_ID = /^[0-9a-f-]{36}#\d{1,10}$/;
const CHAR_ID = /^[0-9a-f-]{36}#\d{1,10}\/[0-9a-f-]{36}#\d{1,10}$/;

function device(session: WebApiSession, handle: unknown): DeviceEntry { return getHandle<DeviceEntry>(session, 'bluetoothDevice', handle); }

function serviceId(entry: DeviceEntry, value: unknown): string {
  if (typeof value !== 'string' || !SERVICE_ID.test(value)) throw webApiError('NOT_FOUND', 'Unknown GATT service');
  const uuid = value.split('#')[0];
  if (!entry.allowed.has(uuid) || blocklisted(uuid)) throw webApiError('SECURITY', 'Origin is not allowed to access the service');
  return value;
}

function characteristicId(entry: DeviceEntry, value: unknown, kind: 'any' | 'reads' | 'writes'): string {
  if (typeof value !== 'string' || !CHAR_ID.test(value)) throw webApiError('NOT_FOUND', 'Unknown GATT characteristic');
  serviceId(entry, value.split('/')[0]);
  const uuid = value.split('/')[1].split('#')[0];
  if (blocklisted(uuid, kind)) throw webApiError('SECURITY', `${kind === 'writes' ? 'writeValue' : kind === 'reads' ? 'readValue' : 'Access'} is blocklisted for this characteristic`);
  return value;
}

function bytes(value: unknown): string {
  if (typeof value !== 'string' || !B64.test(value)) throw webApiError('TYPE', 'Value must be bytes');
  if (Math.floor(value.length * 3 / 4) - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0) > 512) throw webApiError('INVALID_MODIFICATION', 'Value can\'t exceed 512 bytes.');
  return value;
}

export const bluetoothFeature: WebApiFeature = {
  id: 'bluetooth',
  shims: ['navigator.bluetooth', 'BluetoothUUID'],
  longMethods: ['bluetooth.requestDevice', 'bluetooth.connect'],
  methods: () => ({
    'bluetooth.getAvailability': {
      capability: 'bluetooth',
      run: async (context) => {
        requireSession(context);
        try { return { available: (await webPlatformPlugin().bluetoothAvailability()).available === true }; } catch { return { available: false }; }
      },
    },
    'bluetooth.requestDevice': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const normalized = normalizeRequestDeviceOptions(options);
        return exclusive(session, 'bluetooth chooser', async () => {
          const picked: any = await webPlatformPlugin().bluetoothRequestDevice({
            sessionId: session.id,
            appName: String(session.app.manifest?.name ?? context.app.manifest?.name ?? 'This app').slice(0, 80),
            filters: normalized.filters,
            acceptAllDevices: normalized.acceptAllDevices,
          });
          if (typeof picked?.deviceId !== 'string') throw webApiError('NOT_FOUND', 'User cancelled the requestDevice() chooser.');
          const name = typeof picked.name === 'string' ? picked.name.slice(0, 248) : '';
          const handle = putHandle(session, 'bluetoothDevice', { nativeId: picked.deviceId, name, allowed: new Set(normalized.allowed) } satisfies DeviceEntry);
          return { handle, id: handle, name };
        });
      },
    },
    'bluetooth.connect': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        await webPlatformPlugin().bluetoothConnect({ sessionId: session.id, deviceId: entry.nativeId });
        return { connected: true };
      },
    },
    'bluetooth.disconnect': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        await webPlatformPlugin().bluetoothDisconnect({ sessionId: session.id, deviceId: entry.nativeId });
        return {};
      },
    },
    'bluetooth.getPrimaryServices': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        const wanted = options?.service === undefined ? undefined : resolveBluetoothUuid(options.service);
        if (wanted && (blocklisted(wanted) || !entry.allowed.has(wanted))) throw webApiError('SECURITY', `Origin is not allowed to access the service. Tip: Add the service UUID to 'optionalServices' in requestDevice() options. ${wanted}`);
        const result: any = await webPlatformPlugin().bluetoothServices({ sessionId: session.id, deviceId: entry.nativeId });
        const services = (Array.isArray(result?.services) ? result.services : [])
          .filter((service: any) => typeof service?.uuid === 'string' && SERVICE_ID.test(String(service.id)) && entry.allowed.has(service.uuid) && !blocklisted(service.uuid))
          .filter((service: any) => !wanted || service.uuid === wanted)
          .map((service: any) => ({ uuid: service.uuid, id: service.id }));
        if (services.length === 0) throw webApiError('NOT_FOUND', wanted ? `No Services matching UUID ${wanted} found in Device.` : 'No Services found in device.');
        return { services };
      },
    },
    'bluetooth.getCharacteristics': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        const service = serviceId(entry, options?.service);
        const wanted = options?.characteristic === undefined ? undefined : resolveBluetoothUuid(options.characteristic, BLUETOOTH_CHARACTERISTIC_NAMES);
        if (wanted && blocklisted(wanted)) throw webApiError('SECURITY', `getCharacteristic(s) called with blocklisted UUID. ${wanted}`);
        const result: any = await webPlatformPlugin().bluetoothCharacteristics({ sessionId: session.id, deviceId: entry.nativeId, service });
        const characteristics = (Array.isArray(result?.characteristics) ? result.characteristics : [])
          .filter((item: any) => typeof item?.uuid === 'string' && CHAR_ID.test(String(item.id)) && String(item.id).startsWith(`${service}/`) && !blocklisted(item.uuid))
          .filter((item: any) => !wanted || item.uuid === wanted)
          .map((item: any) => ({ uuid: item.uuid, id: item.id, properties: Object.fromEntries(['broadcast', 'read', 'writeWithoutResponse', 'write', 'notify', 'indicate', 'authenticatedSignedWrites', 'reliableWrite', 'writableAuxiliaries'].map((key) => [key, item.properties?.[key] === true])) }));
        if (characteristics.length === 0) throw webApiError('NOT_FOUND', wanted ? `No Characteristics matching UUID ${wanted} found in Service.` : 'No Characteristics found in service.');
        return { characteristics };
      },
    },
    'bluetooth.readValue': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        const characteristic = characteristicId(entry, options?.characteristic, 'reads');
        const result: any = await webPlatformPlugin().bluetoothRead({ sessionId: session.id, deviceId: entry.nativeId, characteristic });
        return { value: typeof result?.value === 'string' ? result.value : '' };
      },
    },
    'bluetooth.writeValue': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        const characteristic = characteristicId(entry, options?.characteristic, 'writes');
        const mode = options?.mode === 'with' || options?.mode === 'without' ? options.mode : 'default';
        await webPlatformPlugin().bluetoothWrite({ sessionId: session.id, deviceId: entry.nativeId, characteristic, value: bytes(options?.value), mode });
        return {};
      },
    },
    'bluetooth.startNotifications': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        const characteristic = characteristicId(entry, options?.characteristic, 'any');
        await webPlatformPlugin().bluetoothNotify({ sessionId: session.id, deviceId: entry.nativeId, characteristic, enable: true });
        return {};
      },
    },
    'bluetooth.stopNotifications': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        const characteristic = characteristicId(entry, options?.characteristic, 'any');
        await webPlatformPlugin().bluetoothNotify({ sessionId: session.id, deviceId: entry.nativeId, characteristic, enable: false });
        return {};
      },
    },
    'bluetooth.forget': {
      capability: 'bluetooth',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const entry = device(session, options?.handle);
        try { await webPlatformPlugin().bluetoothForget({ sessionId: session.id, deviceId: entry.nativeId }); } finally { dropHandle(session, options?.handle); }
        return {};
      },
    },
  }),
  listeners: (_nativeKit, session, emit, options) => ({
    'bluetooth.events': {
      capability: 'bluetooth',
      setup: () => {
        const entry = device(session, options?.handle);
        const remove = onPlatformEvent('bluetooth', entry.nativeId, (event) => {
          if (event.type === 'disconnected') emit({ type: 'disconnected' });
          else if (event.type === 'valuechanged' && typeof event.data?.characteristic === 'string' && typeof event.data?.value === 'string') {
            emit({ type: 'valuechanged', characteristic: event.data.characteristic, value: event.data.value });
          }
        });
        return { remove };
      },
    },
  }),
  release: async (session) => {
    // Native connections of the session are closed by releaseSession; drop the host handles.
    for (const [id] of findHandles(session, 'bluetoothDevice')) dropHandle(session, id);
  },
  shim: String.raw`
    // Real first: Android WebView has no navigator.bluetooth; a real one is kept when present.
    if (!navigator.bluetooth) {
      const BASE = '-0000-1000-8000-00805f9b34fb';
      const NAMES = {
        service: ${JSON.stringify(BLUETOOTH_SERVICE_NAMES)},
        characteristic: ${JSON.stringify(BLUETOOTH_CHARACTERISTIC_NAMES)},
        descriptor: ${JSON.stringify(BLUETOOTH_DESCRIPTOR_NAMES)},
      };
      const canonical = (alias) => {
        const n = Number(alias);
        if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new TypeError('Invalid UUID alias');
        return n.toString(16).padStart(8, '0') + BASE;
      };
      const resolve = (kind) => (name) => {
        if (typeof name === 'number') return canonical(name);
        const s = String(name);
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) return s;
        if (Object.prototype.hasOwnProperty.call(NAMES[kind], s)) return canonical(NAMES[kind][s]);
        throw new TypeError("Invalid " + kind + " name: '" + s + "'");
      };
      const BluetoothUUID = { canonicalUUID: canonical, getService: resolve('service'), getCharacteristic: resolve('characteristic'), getDescriptor: resolve('descriptor') };
      const dataView = (b64) => { const b = b64ToBytes(b64); return new DataView(b.buffer, b.byteOffset, b.byteLength); };
      const devices = [];

      class BluetoothRemoteGATTCharacteristic extends EventTarget {
        constructor(service, wire) {
          super();
          this._wire = wire;
          define(this, 'service', service);
          define(this, 'uuid', wire.uuid);
          define(this, 'properties', Object.freeze(Object.assign({}, wire.properties)));
          this.value = null;
          this.oncharacteristicvaluechanged = null;
        }
        _device() { return this.service.device; }
        _call(method, extra) { return this._device()._call(method, Object.assign({ characteristic: this._wire.id }, extra || {})); }
        async readValue() {
          this._device()._requireConnected();
          const result = await this._call('bluetooth.readValue');
          this.value = dataView(result && result.value);
          fire(this, 'characteristicvaluechanged', {});
          return this.value;
        }
        async _write(value, mode) {
          this._device()._requireConnected();
          const bytes = (await toBytes(value)).slice();
          await this._call('bluetooth.writeValue', { value: bytesToB64(bytes), mode });
          this.value = new DataView(bytes.buffer, 0, bytes.byteLength);
        }
        writeValue(value) { return this._write(value, 'default'); }
        writeValueWithResponse(value) { return this._write(value, 'with'); }
        writeValueWithoutResponse(value) { return this._write(value, 'without'); }
        async startNotifications() {
          this._device()._requireConnected();
          if (!this.properties.notify && !this.properties.indicate) throw dom('NotSupportedError', 'GATT operation not permitted.');
          await this._device()._listen();
          await this._call('bluetooth.startNotifications');
          this._device()._notifying.set(this._wire.id, this);
          return this;
        }
        async stopNotifications() {
          this._device()._notifying.delete(this._wire.id);
          if (this._device().gatt.connected) await this._call('bluetooth.stopNotifications');
          return this;
        }
        async getDescriptor() { throw dom('NotSupportedError', 'GATT descriptors are not available'); }
        async getDescriptors() { throw dom('NotSupportedError', 'GATT descriptors are not available'); }
      }

      class BluetoothRemoteGATTService extends EventTarget {
        constructor(device, wire) {
          super();
          this._wire = wire;
          define(this, 'device', device);
          define(this, 'uuid', wire.uuid);
          define(this, 'isPrimary', true);
        }
        async _characteristics(characteristic) {
          this.device._requireConnected();
          const args = { service: this._wire.id };
          if (characteristic !== undefined) args.characteristic = typeof characteristic === 'number' ? characteristic : BluetoothUUID.getCharacteristic(characteristic);
          const result = await this.device._call('bluetooth.getCharacteristics', args);
          return ((result && result.characteristics) || []).map((wire) => this.device._characteristic(this, wire));
        }
        async getCharacteristic(characteristic) {
          if (characteristic === undefined) throw new TypeError('A characteristic UUID is required');
          return (await this._characteristics(characteristic))[0];
        }
        getCharacteristics(characteristic) { return this._characteristics(characteristic); }
        async getIncludedService() { throw dom('NotSupportedError', 'Included services are not available'); }
        async getIncludedServices() { throw dom('NotSupportedError', 'Included services are not available'); }
      }

      class BluetoothRemoteGATTServer {
        constructor(device) { define(this, 'device', device); this._connected = false; }
        get connected() { return this._connected; }
        async connect() {
          await this.device._call('bluetooth.connect');
          await this.device._listen();
          this._connected = true;
          return this;
        }
        disconnect() {
          if (!this._connected) return;
          this._connected = false;
          this.device._call('bluetooth.disconnect').catch(() => {});
          this.device._disconnected();
        }
        async _services(service) {
          this.device._requireConnected();
          const args = {};
          if (service !== undefined) args.service = typeof service === 'number' ? service : BluetoothUUID.getService(service);
          const result = await this.device._call('bluetooth.getPrimaryServices', args);
          return ((result && result.services) || []).map((wire) => this.device._service(wire));
        }
        async getPrimaryService(service) {
          if (service === undefined) throw new TypeError('A service UUID is required');
          return (await this._services(service))[0];
        }
        getPrimaryServices(service) { return this._services(service); }
      }

      class BluetoothDevice extends EventTarget {
        constructor(wire) {
          super();
          this._handle = wire.handle;
          define(this, 'id', wire.id);
          define(this, 'name', wire.name || undefined);
          define(this, 'gatt', new BluetoothRemoteGATTServer(this));
          this.ongattserverdisconnected = null;
          this._services = new Map();
          this._chars = new Map();
          this._notifying = new Map();
          this._subscription = null;
        }
        _call(method, extra) { return callDom(method, [Object.assign({ handle: this._handle }, extra || {})], 'NetworkError'); }
        _requireConnected() { if (!this.gatt.connected) throw dom('NetworkError', 'GATT Server is disconnected. Cannot perform GATT operations. (Re)connect first with device.gatt.connect.'); }
        _service(wire) { if (!this._services.has(wire.id)) this._services.set(wire.id, new BluetoothRemoteGATTService(this, wire)); return this._services.get(wire.id); }
        _characteristic(service, wire) {
          const known = this._chars.get(wire.id);
          if (known) return known;
          const created = new BluetoothRemoteGATTCharacteristic(service, wire);
          this._chars.set(wire.id, created);
          return created;
        }
        _listen() {
          if (!this._subscription) {
            this._subscription = kit().subscribe('bluetooth.events', (event) => {
              if (!event) return;
              if (event.type === 'disconnected') { if (this.gatt._connected) { this.gatt._connected = false; this._disconnected(); } }
              else if (event.type === 'valuechanged') {
                const characteristic = this._chars.get(event.characteristic);
                if (!characteristic) return;
                characteristic.value = dataView(event.value);
                fire(characteristic, 'characteristicvaluechanged', {});
              }
            }, { handle: this._handle }).catch((error) => { this._subscription = null; throw toDom(error, 'NetworkError'); });
          }
          return this._subscription;
        }
        _disconnected() {
          this._notifying.clear();
          this._services.clear();
          this._chars.clear();
          fire(this, 'gattserverdisconnected', {});
        }
        async forget() {
          const index = devices.indexOf(this);
          if (index >= 0) devices.splice(index, 1);
          const subscription = this._subscription;
          this._subscription = null;
          this.gatt._connected = false;
          await this._call('bluetooth.forget').catch(() => {});
          if (subscription) subscription.then((s) => s && s.remove()).catch(() => {});
        }
        async watchAdvertisements() { throw dom('NotSupportedError', 'watchAdvertisements is not available'); }
      }

      const bluetooth = new EventTarget();
      bluetooth.onavailabilitychanged = null;
      define(bluetooth, 'getAvailability', () => call('bluetooth.getAvailability').then((r) => !!(r && r.available), () => false));
      define(bluetooth, 'getDevices', async () => devices.slice());
      define(bluetooth, 'requestDevice', async (options) => {
        if (!isTop()) throw dom('SecurityError', 'requestDevice() called from cross-origin iframe.');
        requireActivation('requestDevice()');
        const wire = await callDom('bluetooth.requestDevice', [options || {}], 'NotFoundError');
        const created = new BluetoothDevice(wire);
        devices.push(created);
        return created;
      });
      define(navigator, 'bluetooth', bluetooth);
      define(window, 'BluetoothUUID', BluetoothUUID);
      define(window, 'BluetoothDevice', BluetoothDevice);
      define(window, 'BluetoothRemoteGATTServer', BluetoothRemoteGATTServer);
      define(window, 'BluetoothRemoteGATTService', BluetoothRemoteGATTService);
      define(window, 'BluetoothRemoteGATTCharacteristic', BluetoothRemoteGATTCharacteristic);
      permission('bluetooth', 'bluetooth', 'bluetooth.requestDevice');
    }
`,
};
