package dev.nativekit.isolatedbrowser;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothStatusCodes;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Item 17: Web Bluetooth backed by BluetoothLeScanner + BluetoothGatt in the HOST process.
 *
 * requestDevice scans with the mini app's filters and streams matches into the host chooser
 * (MiniAppChooserActivity); the mini app only learns the device the user picked, under a new
 * per-session id. GATT operations are serialized per device (Android allows one in flight).
 * Host JS has already checked services against the granted set and the GATT blocklist; this
 * class checks the device belongs to the session. Service / characteristic ids are
 * "uuid#instance" and "uuid#instance/uuid#instance".
 */
final class WebBluetooth {
    private WebBluetooth() {}

    private static final String CHANNEL = "bluetooth";
    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    private static final long OP_TIMEOUT_MS = 15_000;
    private static final long CONNECT_TIMEOUT_MS = 20_000;
    /** A requestDevice() scan never runs longer than this; the chooser stays open with what it found. */
    static final long SCAN_TIMEOUT_MS = 30_000;
    /** ATT MTU asked for after service discovery, so writes above 20 bytes work. */
    static final int PREFERRED_MTU = 517;
    private static final Handler main = new Handler(Looper.getMainLooper());

    /** A device the user picked for one session. */
    private static final class Device {
        final String id;
        final String sessionId;
        final String address;
        BluetoothGatt gatt;
        boolean connected;
        boolean servicesDiscovered;
        int mtu = 23;
        PluginCall connectCall;
        Runnable connectTimeout;
        final ArrayDeque<Op> queue = new ArrayDeque<>();
        Op current;
        Device(String id, String sessionId, String address) { this.id = id; this.sessionId = sessionId; this.address = address; }
    }

    private interface OpRunner { boolean start(Device device); }

    /** What a queued GATT operation is, so a late callback can be matched to the op it answers. */
    enum OpKind { READ, WRITE, DESCRIPTOR_WRITE, MTU }

    private static final class Op {
        final PluginCall call;
        final OpRunner runner;
        final OpKind kind;
        /** The characteristic or descriptor the op targets (null for MTU). */
        final Object target;
        Runnable timeout;
        Op(PluginCall call, OpKind kind, Object target, OpRunner runner) { this.call = call; this.kind = kind; this.target = target; this.runner = runner; }
    }

    /**
     * A callback answers the in-flight op only when its kind and target match. A callback for an
     * op that already timed out (and whose GATT was dropped) can then never resolve another op.
     */
    static boolean answers(OpKind opKind, Object opTarget, OpKind callbackKind, Object callbackTarget) {
        if (opKind != callbackKind) return false;
        return opTarget == null || callbackTarget == null || opTarget == callbackTarget || opTarget.equals(callbackTarget);
    }

    private static final Map<String, Device> devices = new ConcurrentHashMap<>();
    private static WebSpeech.Emitter emitter;

    // ---------- availability / permissions ----------

    private static BluetoothAdapter adapter(Context context) {
        BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        return manager == null ? null : manager.getAdapter();
    }

    private static boolean hasLe(Context context) {
        return context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE) && adapter(context) != null;
    }

    private static List<String> runtimePermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return Arrays.asList(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT);
        return Arrays.asList(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    static void availability(Context context, PluginCall call) {
        JSObject out = new JSObject();
        out.put("available", hasLe(context));
        call.resolve(out);
    }

    // ---------- requestDevice: scan + host chooser ----------

    private static final class Filter {
        final List<UUID> services = new ArrayList<>();
        String name;
        String namePrefix;
        final List<int[]> manufacturerIds = new ArrayList<>();
        final List<byte[][]> manufacturerData = new ArrayList<>();
        final List<UUID> serviceDataIds = new ArrayList<>();
        final List<byte[][]> serviceData = new ArrayList<>();
    }

    private static byte[] b64(JSONObject object, String key) {
        String value = object == null ? null : object.optString(key, null);
        if (value == null || value.isEmpty()) return new byte[0];
        try { return Base64.decode(value, Base64.DEFAULT); } catch (IllegalArgumentException error) { return new byte[0]; }
    }

    private static List<Filter> parseFilters(PluginCall call) {
        List<Filter> out = new ArrayList<>();
        JSArray raw = call.getArray("filters", new JSArray());
        for (int i = 0; raw != null && i < raw.length() && i < 32; i++) {
            JSONObject item = raw.optJSONObject(i);
            if (item == null) continue;
            Filter filter = new Filter();
            JSONArray services = item.optJSONArray("services");
            for (int j = 0; services != null && j < services.length(); j++) {
                try { filter.services.add(UUID.fromString(services.optString(j))); } catch (IllegalArgumentException ignored) { }
            }
            if (item.has("name")) filter.name = item.optString("name");
            if (item.has("namePrefix")) filter.namePrefix = item.optString("namePrefix");
            JSONArray manufacturer = item.optJSONArray("manufacturerData");
            for (int j = 0; manufacturer != null && j < manufacturer.length(); j++) {
                JSONObject entry = manufacturer.optJSONObject(j);
                if (entry == null) continue;
                filter.manufacturerIds.add(new int[] { entry.optInt("companyIdentifier", -1) });
                filter.manufacturerData.add(new byte[][] { b64(entry, "dataPrefix"), b64(entry, "mask") });
            }
            JSONArray serviceData = item.optJSONArray("serviceData");
            for (int j = 0; serviceData != null && j < serviceData.length(); j++) {
                JSONObject entry = serviceData.optJSONObject(j);
                if (entry == null) continue;
                try {
                    filter.serviceDataIds.add(UUID.fromString(entry.optString("service")));
                    filter.serviceData.add(new byte[][] { b64(entry, "dataPrefix"), b64(entry, "mask") });
                } catch (IllegalArgumentException ignored) { }
            }
            out.add(filter);
        }
        return out;
    }

    private static boolean prefixMatches(byte[] data, byte[] prefix, byte[] mask) {
        if (prefix.length == 0) return true;
        if (data == null || data.length < prefix.length) return false;
        for (int i = 0; i < prefix.length; i++) {
            int m = mask.length == prefix.length ? mask[i] : 0xff;
            if ((data[i] & m) != (prefix[i] & m)) return false;
        }
        return true;
    }

    private static boolean matches(Filter filter, ScanResult result, String name) {
        ScanRecord record = result.getScanRecord();
        if (filter.name != null && !filter.name.equals(name)) return false;
        if (filter.namePrefix != null && (name == null || !name.startsWith(filter.namePrefix))) return false;
        if (!filter.services.isEmpty()) {
            List<ParcelUuid> advertised = record == null ? null : record.getServiceUuids();
            if (advertised == null) return false;
            for (UUID wanted : filter.services) if (!advertised.contains(new ParcelUuid(wanted))) return false;
        }
        for (int i = 0; i < filter.manufacturerIds.size(); i++) {
            int company = filter.manufacturerIds.get(i)[0];
            byte[] data = record == null ? null : record.getManufacturerSpecificData(company);
            if (data == null) return false;
            if (!prefixMatches(data, filter.manufacturerData.get(i)[0], filter.manufacturerData.get(i)[1])) return false;
        }
        for (int i = 0; i < filter.serviceDataIds.size(); i++) {
            byte[] data = record == null ? null : record.getServiceData(new ParcelUuid(filter.serviceDataIds.get(i)));
            if (data == null) return false;
            if (!prefixMatches(data, filter.serviceData.get(i)[0], filter.serviceData.get(i)[1])) return false;
        }
        return true;
    }

    /** One ScanFilter per filter when every filter names services; null (no hardware filter) otherwise. */
    private static List<ScanFilter> hardwareFilters(List<Filter> filters) {
        List<ScanFilter> out = new ArrayList<>();
        for (Filter filter : filters) {
            if (filter.services.isEmpty()) return null;
            out.add(new ScanFilter.Builder().setServiceUuid(new ParcelUuid(filter.services.get(0))).build());
        }
        return out.isEmpty() ? null : out;
    }

    /** Android 6-11 return no BLE scan results while Location services are off. */
    private static boolean locationReadyForScan(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        LocationManager location = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (location == null) return true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) return location.isLocationEnabled();
        try {
            return location.isProviderEnabled(LocationManager.GPS_PROVIDER) || location.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
        } catch (Exception ignored) { return true; }
    }

    @SuppressLint("MissingPermission")
    static void requestDevice(Context context, PluginCall call, WebSpeech.Emitter events) {
        emitter = events;
        if (!hasLe(context)) { NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "Bluetooth Low Energy is not available on this device."); return; }
        String sessionId = call.getString("sessionId", "");
        String appName = call.getString("appName", "This app");
        boolean acceptAll = Boolean.TRUE.equals(call.getBoolean("acceptAllDevices", false));
        List<Filter> filters = parseFilters(call);
        if (!acceptAll && filters.isEmpty()) { NativeKitWebPlatformPlugin.fail(call, "TYPE", "filters must not be empty"); return; }
        MiniAppRuntimePermissionActivity.request(context, runtimePermissions(), granted -> {
            if (!granted.containsAll(runtimePermissions())) { NativeKitWebPlatformPlugin.fail(call, "NOT_ALLOWED", "Bluetooth permission denied."); return; }
            BluetoothAdapter bt = adapter(context);
            if (bt == null || !bt.isEnabled()) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "Bluetooth adapter not available."); return; }
            BluetoothLeScanner scanner = bt.getBluetoothLeScanner();
            if (scanner == null) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "Bluetooth adapter not available."); return; }
            Map<String, MiniAppChooserActivity.Item> found = new LinkedHashMap<>();
            final MiniAppChooserActivity.Handle[] chooser = new MiniAppChooserActivity.Handle[1];
            ScanCallback scan = new ScanCallback() {
                @Override public void onScanResult(int type, ScanResult result) {
                    BluetoothDevice device = result.getDevice();
                    String name = null;
                    try { name = device.getName(); } catch (SecurityException ignored) { }
                    if (name == null && result.getScanRecord() != null) name = result.getScanRecord().getDeviceName();
                    if (!acceptAll) {
                        boolean any = false;
                        for (Filter filter : filters) if (matches(filter, result, name)) { any = true; break; }
                        if (!any) return;
                    }
                    String label = (name == null || name.isEmpty()) ? "Unknown or unsupported device (" + device.getAddress() + ")" : name;
                    synchronized (found) {
                        MiniAppChooserActivity.Item previous = found.get(device.getAddress());
                        if (previous != null && previous.label.equals(label)) return;
                        found.put(device.getAddress(), new MiniAppChooserActivity.Item(device.getAddress(), label));
                        if (chooser[0] != null) chooser[0].update(new ArrayList<>(found.values()));
                    }
                }
                @Override public void onBatchScanResults(List<ScanResult> results) { for (ScanResult result : results) onScanResult(0, result); }
            };
            if (!locationReadyForScan(context)) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "Turn on Location services: Android needs them to find Bluetooth devices."); return; }
            // Hardware filters when every filter names services (the common case), so the radio
            // does the matching; software matching below still applies to everything.
            List<ScanFilter> scanFilters = acceptAll ? null : hardwareFilters(filters);
            ScanSettings settings = new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_BALANCED).build();
            final boolean[] scanning = { false };
            Runnable stopScan = () -> {
                if (!scanning[0]) return;
                scanning[0] = false;
                try { scanner.stopScan(scan); } catch (Exception ignored) { }
            };
            try { scanner.startScan(scanFilters, settings, scan); scanning[0] = true; }
            catch (SecurityException error) { NativeKitWebPlatformPlugin.fail(call, "NOT_ALLOWED", "Bluetooth permission denied."); return; }
            main.postDelayed(stopScan, SCAN_TIMEOUT_MS);
            chooser[0] = MiniAppChooserActivity.show(context, appName + " wants to pair", "Pick a Bluetooth device", new ArrayList<>(), picked -> {
                main.removeCallbacks(stopScan);
                stopScan.run();
                if (picked == null) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "User cancelled the requestDevice() chooser."); return; }
                String id = UUID.randomUUID().toString();
                devices.put(id, new Device(id, sessionId, picked));
                String label;
                synchronized (found) { MiniAppChooserActivity.Item item = found.get(picked); label = item == null ? "" : item.label; }
                JSObject out = new JSObject();
                out.put("deviceId", id);
                out.put("name", label.startsWith("Unknown or unsupported device") ? "" : label);
                call.resolve(out);
            });
        });
    }

    // ---------- connection ----------

    private static Device device(PluginCall call) {
        Device device = devices.get(call.getString("deviceId", ""));
        if (device == null || !device.sessionId.equals(call.getString("sessionId", ""))) {
            NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "Unknown Bluetooth device");
            return null;
        }
        return device;
    }

    private static JSObject eventData() { return new JSObject(); }

    private static void emit(Device device, String type, JSObject data) {
        WebSpeech.Emitter out = emitter;
        if (out != null) out.emit(CHANNEL, device.id, type, data == null ? eventData() : data);
    }

    private static BluetoothGattCallback callback(Device device) {
        return new BluetoothGattCallback() {
            @SuppressLint("MissingPermission")
            @Override public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
                main.post(() -> {
                    if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                        device.connected = true;
                        try { if (!gatt.discoverServices()) failConnect(device, "Service discovery failed."); }
                        catch (SecurityException error) { failConnect(device, "Bluetooth permission denied."); }
                    } else {
                        boolean was = device.connected;
                        device.connected = false;
                        device.servicesDiscovered = false;
                        failConnect(device, "Connection failed for unknown reason.");
                        failQueue(device, "GATT Server is disconnected.");
                        try { gatt.close(); } catch (Exception ignored) { }
                        if (device.gatt == gatt) device.gatt = null;
                        if (was) emit(device, "disconnected", null);
                    }
                });
            }

            @Override public void onServicesDiscovered(BluetoothGatt gatt, int status) {
                main.post(() -> {
                    if (status != BluetoothGatt.GATT_SUCCESS) { failConnect(device, "Service discovery failed."); return; }
                    device.servicesDiscovered = true;
                    PluginCall pending = device.connectCall;
                    device.connectCall = null;
                    if (device.connectTimeout != null) main.removeCallbacks(device.connectTimeout);
                    if (pending != null) pending.resolve();
                    requestMtu(device);
                });
            }

            @Override public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
                main.post(() -> {
                    if (status == BluetoothGatt.GATT_SUCCESS) device.mtu = mtu;
                    finishOp(device, OpKind.MTU, null, BluetoothGatt.GATT_SUCCESS, null);
                });
            }

            @SuppressWarnings("deprecation")
            @Override public void onCharacteristicRead(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
                byte[] value = characteristic.getValue();
                main.post(() -> finishRead(device, characteristic, status, value));
            }

            @Override public void onCharacteristicRead(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value, int status) {
                main.post(() -> finishRead(device, characteristic, status, value));
            }

            @Override public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
                main.post(() -> finishOp(device, OpKind.WRITE, characteristic, status, null));
            }

            @Override public void onDescriptorWrite(BluetoothGatt gatt, BluetoothGattDescriptor descriptor, int status) {
                main.post(() -> finishOp(device, OpKind.DESCRIPTOR_WRITE, descriptor, status, null));
            }

            @SuppressWarnings("deprecation")
            @Override public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic) {
                changed(device, characteristic, characteristic.getValue());
            }

            @Override public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value) {
                changed(device, characteristic, value);
            }
        };
    }

    private static void changed(Device device, BluetoothGattCharacteristic characteristic, byte[] value) {
        JSObject data = new JSObject();
        data.put("characteristic", characteristicId(characteristic));
        data.put("value", Base64.encodeToString(value == null ? new byte[0] : value, Base64.NO_WRAP));
        main.post(() -> emit(device, "valuechanged", data));
    }

    private static void failConnect(Device device, String message) {
        PluginCall pending = device.connectCall;
        device.connectCall = null;
        if (device.connectTimeout != null) main.removeCallbacks(device.connectTimeout);
        if (pending != null) NativeKitWebPlatformPlugin.fail(pending, "NETWORK", message);
    }

    @SuppressLint("MissingPermission")
    static void connect(Context context, PluginCall call) {
        Device device = device(call);
        if (device == null) return;
        main.post(() -> {
            if (device.connected && device.servicesDiscovered && device.gatt != null) { call.resolve(); return; }
            if (device.connectCall != null) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "A connection is already in progress."); return; }
            BluetoothAdapter bt = adapter(context);
            if (bt == null || !bt.isEnabled()) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "Bluetooth adapter not available."); return; }
            try {
                BluetoothDevice remote = bt.getRemoteDevice(device.address);
                device.connectCall = call;
                device.connectTimeout = () -> {
                    failConnect(device, "Connection attempt timed out.");
                    if (!device.connected && device.gatt != null) { try { device.gatt.close(); } catch (Exception ignored) { } device.gatt = null; }
                };
                main.postDelayed(device.connectTimeout, CONNECT_TIMEOUT_MS);
                if (device.gatt != null) { try { device.gatt.close(); } catch (Exception ignored) { } }
                device.gatt = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                    ? remote.connectGatt(context, false, callback(device), BluetoothDevice.TRANSPORT_LE)
                    : remote.connectGatt(context, false, callback(device));
                if (device.gatt == null) failConnect(device, "Connection failed for unknown reason.");
            } catch (SecurityException error) {
                failConnect(device, "Bluetooth permission denied.");
            } catch (IllegalArgumentException error) {
                failConnect(device, "Unknown Bluetooth device address.");
            }
        });
    }

    @SuppressLint("MissingPermission")
    private static void close(Device device) {
        failConnect(device, "Connection was aborted.");
        failQueue(device, "GATT Server is disconnected.");
        device.connected = false;
        device.servicesDiscovered = false;
        device.mtu = 23;
        if (device.gatt != null) {
            try { device.gatt.disconnect(); device.gatt.close(); } catch (Exception ignored) { }
            device.gatt = null;
        }
    }

    static void disconnect(PluginCall call) {
        Device device = device(call);
        if (device == null) return;
        main.post(() -> { close(device); call.resolve(); });
    }

    static void forget(PluginCall call) {
        Device device = device(call);
        if (device == null) return;
        main.post(() -> { close(device); devices.remove(device.id); call.resolve(); });
    }

    // ---------- GATT tree ----------

    private static String serviceId(BluetoothGattService service) { return service.getUuid().toString().toLowerCase(Locale.ROOT) + "#" + service.getInstanceId(); }
    private static String characteristicId(BluetoothGattCharacteristic characteristic) {
        return serviceId(characteristic.getService()) + "/" + characteristic.getUuid().toString().toLowerCase(Locale.ROOT) + "#" + characteristic.getInstanceId();
    }

    private static Device ready(PluginCall call) {
        Device device = device(call);
        if (device == null) return null;
        if (!device.connected || !device.servicesDiscovered || device.gatt == null) {
            NativeKitWebPlatformPlugin.fail(call, "NETWORK", "GATT Server is disconnected. Cannot perform GATT operations.");
            return null;
        }
        return device;
    }

    private static BluetoothGattService findService(Device device, String id) {
        if (id == null || device.gatt == null) return null;
        for (BluetoothGattService service : device.gatt.getServices()) if (serviceId(service).equals(id)) return service;
        return null;
    }

    private static BluetoothGattCharacteristic findCharacteristic(Device device, String id) {
        if (id == null) return null;
        int slash = id.indexOf('/');
        if (slash < 0) return null;
        BluetoothGattService service = findService(device, id.substring(0, slash));
        if (service == null) return null;
        for (BluetoothGattCharacteristic characteristic : service.getCharacteristics()) if (characteristicId(characteristic).equals(id)) return characteristic;
        return null;
    }

    static void services(PluginCall call) {
        main.post(() -> {
            Device device = ready(call);
            if (device == null) return;
            JSArray list = new JSArray();
            for (BluetoothGattService service : device.gatt.getServices()) {
                if (service.getType() != BluetoothGattService.SERVICE_TYPE_PRIMARY) continue;
                JSObject item = new JSObject();
                item.put("uuid", service.getUuid().toString().toLowerCase(Locale.ROOT));
                item.put("id", serviceId(service));
                list.put(item);
            }
            JSObject out = new JSObject();
            out.put("services", list);
            call.resolve(out);
        });
    }

    static void characteristics(PluginCall call) {
        main.post(() -> {
            Device device = ready(call);
            if (device == null) return;
            BluetoothGattService service = findService(device, call.getString("service"));
            if (service == null) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "GATT Service no longer exists."); return; }
            JSArray list = new JSArray();
            for (BluetoothGattCharacteristic characteristic : service.getCharacteristics()) {
                int p = characteristic.getProperties();
                JSObject properties = new JSObject();
                properties.put("broadcast", (p & BluetoothGattCharacteristic.PROPERTY_BROADCAST) != 0);
                properties.put("read", (p & BluetoothGattCharacteristic.PROPERTY_READ) != 0);
                properties.put("writeWithoutResponse", (p & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0);
                properties.put("write", (p & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0);
                properties.put("notify", (p & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0);
                properties.put("indicate", (p & BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0);
                properties.put("authenticatedSignedWrites", (p & BluetoothGattCharacteristic.PROPERTY_SIGNED_WRITE) != 0);
                properties.put("reliableWrite", (p & BluetoothGattCharacteristic.PROPERTY_EXTENDED_PROPS) != 0);
                properties.put("writableAuxiliaries", false);
                JSObject item = new JSObject();
                item.put("uuid", characteristic.getUuid().toString().toLowerCase(Locale.ROOT));
                item.put("id", characteristicId(characteristic));
                item.put("properties", properties);
                list.put(item);
            }
            JSObject out = new JSObject();
            out.put("characteristics", list);
            call.resolve(out);
        });
    }

    // ---------- serialized GATT operations ----------

    private static void enqueue(Device device, Op op) {
        device.queue.add(op);
        pump(device);
    }

    @SuppressLint("MissingPermission")
    private static void requestMtu(Device device) {
        enqueue(device, new Op(null, OpKind.MTU, null, d -> d.gatt.requestMtu(PREFERRED_MTU)));
    }

    private static void pump(Device device) {
        while (device.current == null && !device.queue.isEmpty()) {
            Op op = device.queue.poll();
            if (!device.connected || device.gatt == null) { failOp(op, "NETWORK", "GATT Server is disconnected."); continue; }
            device.current = op;
            boolean started;
            try { started = op.runner.start(device); } catch (SecurityException error) { started = false; }
            if (!started) {
                device.current = null;
                // The stack refuses a start while it is busy: that is a NetworkError, not NotSupported.
                failOp(op, "NETWORK", "GATT operation already in progress.");
                continue;
            }
            if (device.current == op) {
                op.timeout = () -> {
                    if (device.current != op) return;
                    device.current = null;
                    if (op.kind == OpKind.MTU) {
                        // A peripheral that never answers the MTU exchange keeps the default MTU:
                        // the connection stays up (a late onMtuChanged only updates the MTU, it
                        // answers no other op kind) and the queue goes on.
                        pump(device);
                        return;
                    }
                    failOp(op, "NETWORK", "GATT operation timed out.");
                    // Android still runs the timed-out op; its late callback must not answer the
                    // next op, so the connection is dropped and every queued op fails.
                    close(device);
                    emit(device, "disconnected", null);
                };
                main.postDelayed(op.timeout, OP_TIMEOUT_MS);
            }
        }
    }

    private static void failOp(Op op, String code, String message) {
        if (op.call != null) NativeKitWebPlatformPlugin.fail(op.call, code, message);
    }

    private static void finishOp(Device device, OpKind kind, Object target, int status, JSObject result) {
        Op op = device.current;
        if (op == null || !answers(op.kind, op.target, kind, target)) return;
        device.current = null;
        if (op.timeout != null) main.removeCallbacks(op.timeout);
        if (op.call == null) { pump(device); return; }
        if (status == BluetoothGatt.GATT_SUCCESS) op.call.resolve(result == null ? new JSObject() : result);
        else if (status == BluetoothGatt.GATT_READ_NOT_PERMITTED || status == BluetoothGatt.GATT_WRITE_NOT_PERMITTED || status == BluetoothGatt.GATT_REQUEST_NOT_SUPPORTED) NativeKitWebPlatformPlugin.fail(op.call, "NOT_SUPPORTED", "GATT operation not permitted.");
        else if (status == BluetoothGatt.GATT_INSUFFICIENT_AUTHENTICATION || status == BluetoothGatt.GATT_INSUFFICIENT_ENCRYPTION) NativeKitWebPlatformPlugin.fail(op.call, "SECURITY", "GATT operation failed due to insufficient authentication.");
        else if (status == BluetoothGatt.GATT_INVALID_ATTRIBUTE_LENGTH) NativeKitWebPlatformPlugin.fail(op.call, "INVALID_MODIFICATION", "GATT operation failed: invalid attribute length.");
        else NativeKitWebPlatformPlugin.fail(op.call, "NETWORK", "GATT operation failed for unknown reason.");
        pump(device);
    }

    private static void finishRead(Device device, BluetoothGattCharacteristic characteristic, int status, byte[] value) {
        JSObject out = new JSObject();
        out.put("value", Base64.encodeToString(value == null ? new byte[0] : value, Base64.NO_WRAP));
        finishOp(device, OpKind.READ, characteristic, status, out);
    }

    private static void failQueue(Device device, String message) {
        Op op = device.current;
        device.current = null;
        if (op != null) { if (op.timeout != null) main.removeCallbacks(op.timeout); failOp(op, "NETWORK", message); }
        while (!device.queue.isEmpty()) failOp(device.queue.poll(), "NETWORK", message);
    }

    @SuppressLint("MissingPermission")
    static void read(PluginCall call) {
        main.post(() -> {
            Device device = ready(call);
            if (device == null) return;
            BluetoothGattCharacteristic characteristic = findCharacteristic(device, call.getString("characteristic"));
            if (characteristic == null) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "GATT Characteristic no longer exists."); return; }
            if ((characteristic.getProperties() & BluetoothGattCharacteristic.PROPERTY_READ) == 0) { NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "GATT operation not permitted."); return; }
            enqueue(device, new Op(call, OpKind.READ, characteristic, d -> d.gatt.readCharacteristic(characteristic)));
        });
    }

    @SuppressLint("MissingPermission")
    @SuppressWarnings("deprecation")
    private static boolean writeCharacteristic(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value, int type) {
        if (Build.VERSION.SDK_INT >= 33) return gatt.writeCharacteristic(characteristic, value, type) == BluetoothStatusCodes.SUCCESS;
        characteristic.setWriteType(type);
        characteristic.setValue(value);
        return gatt.writeCharacteristic(characteristic);
    }

    @SuppressLint("MissingPermission")
    @SuppressWarnings("deprecation")
    private static boolean writeDescriptor(BluetoothGatt gatt, BluetoothGattDescriptor descriptor, byte[] value) {
        if (Build.VERSION.SDK_INT >= 33) return gatt.writeDescriptor(descriptor, value) == BluetoothStatusCodes.SUCCESS;
        descriptor.setValue(value);
        return gatt.writeDescriptor(descriptor);
    }

    static void write(PluginCall call) {
        main.post(() -> {
            Device device = ready(call);
            if (device == null) return;
            BluetoothGattCharacteristic characteristic = findCharacteristic(device, call.getString("characteristic"));
            if (characteristic == null) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "GATT Characteristic no longer exists."); return; }
            byte[] value;
            try { value = Base64.decode(call.getString("value", ""), Base64.DEFAULT); } catch (IllegalArgumentException error) { NativeKitWebPlatformPlugin.fail(call, "TYPE", "Value must be bytes"); return; }
            if (value.length > 512) { NativeKitWebPlatformPlugin.fail(call, "INVALID_MODIFICATION", "Value can't exceed 512 bytes."); return; }
            int p = characteristic.getProperties();
            String mode = call.getString("mode", "default");
            int type;
            if ("without".equals(mode)) {
                if ((p & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) == 0) { NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "GATT operation not permitted."); return; }
                type = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE;
            } else if ("with".equals(mode)) {
                if ((p & BluetoothGattCharacteristic.PROPERTY_WRITE) == 0) { NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "GATT operation not permitted."); return; }
                type = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT;
            } else if ((p & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0) {
                type = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT;
            } else if ((p & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0) {
                type = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE;
            } else { NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "GATT operation not permitted."); return; }
            final int writeType = type;
            if (writeType == BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE && value.length > device.mtu - 3) {
                NativeKitWebPlatformPlugin.fail(call, "INVALID_MODIFICATION", "Value is larger than the negotiated MTU allows (" + (device.mtu - 3) + " bytes).");
                return;
            }
            enqueue(device, new Op(call, OpKind.WRITE, characteristic, d -> writeCharacteristic(d.gatt, characteristic, value, writeType)));
        });
    }

    @SuppressLint("MissingPermission")
    static void setNotifications(PluginCall call) {
        main.post(() -> {
            Device device = ready(call);
            if (device == null) return;
            BluetoothGattCharacteristic characteristic = findCharacteristic(device, call.getString("characteristic"));
            if (characteristic == null) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "GATT Characteristic no longer exists."); return; }
            boolean enable = Boolean.TRUE.equals(call.getBoolean("enable", true));
            int p = characteristic.getProperties();
            boolean notify = (p & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0;
            boolean indicate = (p & BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0;
            if (enable && !notify && !indicate) { NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "GATT operation not permitted."); return; }
            try {
                if (!device.gatt.setCharacteristicNotification(characteristic, enable)) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "GATT operation failed for unknown reason."); return; }
            } catch (SecurityException error) { NativeKitWebPlatformPlugin.fail(call, "NOT_ALLOWED", "Bluetooth permission denied."); return; }
            BluetoothGattDescriptor cccd = characteristic.getDescriptor(CCCD);
            if (cccd == null) { call.resolve(); return; }
            byte[] value = !enable ? BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE
                : notify ? BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE : BluetoothGattDescriptor.ENABLE_INDICATION_VALUE;
            enqueue(device, new Op(call, OpKind.DESCRIPTOR_WRITE, cccd, d -> writeDescriptor(d.gatt, cccd, value)));
        });
    }

    /** Closes every connection the session holds (null: every session). */
    static void release(String sessionId) {
        main.post(() -> {
            for (Device device : new ArrayList<>(devices.values())) {
                if (sessionId != null && !sessionId.equals(device.sessionId)) continue;
                close(device);
                devices.remove(device.id);
            }
        });
    }
}
