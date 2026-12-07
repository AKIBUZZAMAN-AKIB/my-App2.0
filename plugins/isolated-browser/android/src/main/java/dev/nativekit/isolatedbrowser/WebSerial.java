package dev.nativekit.isolatedbrowser;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Item 19: USB OTG serial (NativeKit.serial) in the HOST process: UsbManager + USB host API.
 *
 * Only CDC-ACM devices (a communication interface of class 2 / subclass 2 plus a data interface
 * of class 10 with bulk IN and OUT endpoints) are listed. A device needs BOTH interfaces: the
 * control interface carries SET_LINE_CODING. Single-interface CDC devices and vendor bridges
 * (CH340, CP210x, FTDI) have no CDC control interface and are never shown (docs/MINI-APP-WEB-RUNTIME.md). The
 * host chooser shows them, then Android's own USB permission dialog runs for the picked
 * device. open() claims the interfaces, sends SET_LINE_CODING and SET_CONTROL_LINE_STATE and
 * starts a reader thread that streams bulk IN data as `data` events; a detach or a read error
 * ends the port with `lost`.
 */
final class WebSerial {
    private WebSerial() {}

    private static final String CHANNEL = "serial";
    private static final String ACTION_PERMISSION = "dev.nativekit.isolatedbrowser.USB_PERMISSION";
    private static final int SET_LINE_CODING = 0x20;
    private static final int SET_CONTROL_LINE_STATE = 0x22;
    private static final int SEND_BREAK = 0x23;
    private static final int REQUEST_TYPE_CLASS_OUT = 0x21;
    private static final int TIMEOUT_MS = 2000;
    /** Reads are batched into one `data` event per this many ms or bytes, whichever comes first. */
    static final long READ_BATCH_MS = 16;
    static final int READ_BATCH_BYTES = 4096;
    private static final long READER_JOIN_MS = 1000;
    private static final Handler main = new Handler(Looper.getMainLooper());

    /** The CDC-ACM layout of a device. */
    private static final class Layout {
        UsbInterface control;
        UsbInterface data;
        UsbEndpoint in;
        UsbEndpoint out;
    }

    private static final class Port {
        final String id;
        final String sessionId;
        final String deviceName;
        UsbDeviceConnection connection;
        Layout layout;
        Thread reader;
        volatile boolean open;
        /** Set before the connection closes; the reader checks it on every loop. */
        volatile boolean stopping;
        boolean dtr;
        boolean rts;
        final ExecutorService writer = Executors.newSingleThreadExecutor();
        Port(String id, String sessionId, String deviceName) { this.id = id; this.sessionId = sessionId; this.deviceName = deviceName; }
    }

    private static final Map<String, Port> ports = new ConcurrentHashMap<>();
    private static WebSpeech.Emitter emitter;
    private static BroadcastReceiver detachReceiver;

    private static UsbManager usb(Context context) { return (UsbManager) context.getSystemService(Context.USB_SERVICE); }

    static Layout layout(UsbDevice device) {
        Layout layout = new Layout();
        for (int i = 0; i < device.getInterfaceCount(); i++) {
            UsbInterface iface = device.getInterface(i);
            if (iface.getInterfaceClass() == UsbConstants.USB_CLASS_COMM && iface.getInterfaceSubclass() == 2 && layout.control == null) layout.control = iface;
            if (iface.getInterfaceClass() == UsbConstants.USB_CLASS_CDC_DATA && layout.data == null) {
                UsbEndpoint in = null;
                UsbEndpoint out = null;
                for (int e = 0; e < iface.getEndpointCount(); e++) {
                    UsbEndpoint endpoint = iface.getEndpoint(e);
                    if (endpoint.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) continue;
                    if (endpoint.getDirection() == UsbConstants.USB_DIR_IN && in == null) in = endpoint;
                    if (endpoint.getDirection() == UsbConstants.USB_DIR_OUT && out == null) out = endpoint;
                }
                if (in != null && out != null) { layout.data = iface; layout.in = in; layout.out = out; }
            }
        }
        if (layout.control == null || layout.data == null) return null;
        return layout;
    }

    private static void emit(Port port, String type, JSObject data) {
        WebSpeech.Emitter out = emitter;
        if (out != null) out.emit(CHANNEL, port.id, type, data == null ? new JSObject() : data);
    }

    private static void ensureDetachReceiver(Context context) {
        if (detachReceiver != null) return;
        detachReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context ctx, Intent intent) {
                UsbDevice device = intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
                if (device == null) return;
                for (Port port : new ArrayList<>(ports.values())) {
                    if (!port.deviceName.equals(device.getDeviceName())) continue;
                    closePort(port);
                    ports.remove(port.id);
                    port.writer.shutdown();
                    emit(port, "lost", null);
                }
            }
        };
        IntentFilter filter = new IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED);
        Context app = context.getApplicationContext();
        ContextCompat.registerReceiver(app, detachReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
    }

    // ---------- requestPort ----------

    private static boolean filtersMatch(JSArray filters, UsbDevice device) {
        if (filters == null || filters.length() == 0) return true;
        for (int i = 0; i < filters.length(); i++) {
            JSONObject filter = filters.optJSONObject(i);
            if (filter == null) continue;
            if (filter.has("usbVendorId") && filter.optInt("usbVendorId", -1) != device.getVendorId()) continue;
            if (filter.has("usbProductId") && filter.optInt("usbProductId", -1) != device.getProductId()) continue;
            return true;
        }
        return false;
    }

    private static String label(UsbDevice device) {
        String name = null;
        try { name = device.getProductName(); } catch (SecurityException ignored) { }
        String ids = String.format("%04x:%04x", device.getVendorId(), device.getProductId());
        return (name == null || name.isEmpty()) ? "USB serial device (" + ids + ")" : name + " (" + ids + ")";
    }

    static void requestPort(Context context, PluginCall call, WebSpeech.Emitter events) {
        emitter = events;
        if (!context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_USB_HOST) || usb(context) == null) {
            NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "USB host mode is not available on this device.");
            return;
        }
        ensureDetachReceiver(context);
        String sessionId = call.getString("sessionId", "");
        String appName = call.getString("appName", "This app");
        JSArray filters = call.getArray("filters", new JSArray());
        List<MiniAppChooserActivity.Item> items = new ArrayList<>();
        Map<String, UsbDevice> byName = new ConcurrentHashMap<>();
        for (UsbDevice device : usb(context).getDeviceList().values()) {
            if (layout(device) == null || !filtersMatch(filters, device)) continue;
            byName.put(device.getDeviceName(), device);
            items.add(new MiniAppChooserActivity.Item(device.getDeviceName(), label(device)));
        }
        MiniAppChooserActivity.show(context, appName + " wants to connect to a serial port", "Pick a USB serial device", items, picked -> {
            UsbDevice device = picked == null ? null : byName.get(picked);
            if (device == null) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "No port selected by the user."); return; }
            askPermission(context, device, granted -> {
                if (!granted) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "No port selected by the user."); return; }
                String id = UUID.randomUUID().toString();
                ports.put(id, new Port(id, sessionId, device.getDeviceName()));
                JSObject out = new JSObject();
                out.put("portId", id);
                out.put("usbVendorId", device.getVendorId());
                out.put("usbProductId", device.getProductId());
                call.resolve(out);
            });
        });
    }

    private interface PermissionCallback { void done(boolean granted); }

    private static void askPermission(Context context, UsbDevice device, PermissionCallback callback) {
        UsbManager manager = usb(context);
        if (manager.hasPermission(device)) { callback.done(true); return; }
        Context app = context.getApplicationContext();
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context ctx, Intent intent) {
                try { app.unregisterReceiver(this); } catch (Exception ignored) { }
                boolean granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false) && manager.hasPermission(device);
                main.post(() -> callback.done(granted));
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_PERMISSION);
        ContextCompat.registerReceiver(app, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
        Intent intent = new Intent(ACTION_PERMISSION).setPackage(app.getPackageName());
        int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
        manager.requestPermission(device, PendingIntent.getBroadcast(app, 0, intent, flags));
    }

    // ---------- port operations ----------

    private static Port port(PluginCall call) {
        Port port = ports.get(call.getString("portId", ""));
        if (port == null || !port.sessionId.equals(call.getString("sessionId", ""))) {
            NativeKitWebPlatformPlugin.fail(call, "NETWORK", "The device has been lost.");
            return null;
        }
        return port;
    }

    private static UsbDevice find(Context context, String deviceName) {
        UsbManager manager = usb(context);
        return manager == null ? null : manager.getDeviceList().get(deviceName);
    }

    private static boolean control(Port port, int request, int value, byte[] data) {
        int index = port.layout.control.getId();
        return port.connection.controlTransfer(REQUEST_TYPE_CLASS_OUT, request, value, index, data, data == null ? 0 : data.length, TIMEOUT_MS) >= 0;
    }

    private static boolean lineState(Port port) {
        return control(port, SET_CONTROL_LINE_STATE, (port.dtr ? 1 : 0) | (port.rts ? 2 : 0), null);
    }

    static void open(Context context, PluginCall call) {
        Port port = port(call);
        if (port == null) return;
        synchronized (port) {
            if (port.open) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "The port is already open."); return; }
            UsbDevice device = find(context, port.deviceName);
            if (device == null) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "The device has been lost."); return; }
            Layout layout = layout(device);
            UsbManager manager = usb(context);
            if (layout == null || !manager.hasPermission(device)) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "Failed to open serial port."); return; }
            UsbDeviceConnection connection = manager.openDevice(device);
            if (connection == null) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "Failed to open serial port."); return; }
            if (!connection.claimInterface(layout.control, true) || !connection.claimInterface(layout.data, true)) {
                connection.close();
                NativeKitWebPlatformPlugin.fail(call, "NETWORK", "Failed to open serial port.");
                return;
            }
            port.connection = connection;
            port.layout = layout;
            int baud = call.getInt("baudRate", 9600);
            int stopBits = call.getInt("stopBits", 1);
            String parity = call.getString("parity", "none");
            int dataBits = call.getInt("dataBits", 8);
            int bufferSize = Math.max(64, Math.min(call.getInt("bufferSize", 255), 16384));
            byte[] coding = new byte[] {
                (byte) (baud & 0xff), (byte) ((baud >> 8) & 0xff), (byte) ((baud >> 16) & 0xff), (byte) ((baud >> 24) & 0xff),
                (byte) (stopBits == 2 ? 2 : 0),
                (byte) ("odd".equals(parity) ? 1 : "even".equals(parity) ? 2 : 0),
                (byte) dataBits,
            };
            port.stopping = false;
            port.dtr = true;
            port.rts = true;
            if (!control(port, SET_LINE_CODING, 0, coding) || !lineState(port)) {
                closePort(port);
                NativeKitWebPlatformPlugin.fail(call, "NETWORK", "Failed to open serial port.");
                return;
            }
            port.open = true;
            startReader(port, bufferSize);
        }
        call.resolve();
    }

    private static void startReader(Port port, int bufferSize) {
        UsbDeviceConnection connection = port.connection;
        UsbEndpoint in = port.layout.in;
        Thread reader = new Thread(() -> {
            byte[] buffer = new byte[Math.max(bufferSize, in.getMaxPacketSize())];
            java.io.ByteArrayOutputStream batch = new java.io.ByteArrayOutputStream(READ_BATCH_BYTES);
            long batchStarted = 0;
            int errors = 0;
            while (!port.stopping && port.open && port.connection == connection && !Thread.currentThread().isInterrupted()) {
                int read = connection.bulkTransfer(in, buffer, buffer.length, (int) READ_BATCH_MS);
                if (port.stopping || !port.open) break;
                if (read > 0) {
                    errors = 0;
                    if (batch.size() == 0) batchStarted = android.os.SystemClock.uptimeMillis();
                    batch.write(buffer, 0, read);
                } else if (read < 0) {
                    // A timeout also reads -1 on many devices: only a lost device ends the port (detach receiver).
                    if (++errors > 500) { try { Thread.sleep(20); } catch (InterruptedException ignored) { break; } }
                }
                if (batch.size() > 0 && (batch.size() >= READ_BATCH_BYTES || android.os.SystemClock.uptimeMillis() - batchStarted >= READ_BATCH_MS)) {
                    flushBatch(port, batch);
                }
            }
            if (batch.size() > 0 && !port.stopping) flushBatch(port, batch);
        }, "nativekit-serial-" + port.id.substring(0, 8));
        reader.setDaemon(true);
        port.reader = reader;
        reader.start();
    }

    private static void flushBatch(Port port, java.io.ByteArrayOutputStream batch) {
        JSObject data = new JSObject();
        data.put("data", Base64.encodeToString(batch.toByteArray(), Base64.NO_WRAP));
        batch.reset();
        emit(port, "data", data);
    }

    static void write(PluginCall call) {
        Port port = port(call);
        if (port == null) return;
        if (!port.open) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "The port is closed."); return; }
        byte[] data;
        try { data = Base64.decode(call.getString("data", ""), Base64.DEFAULT); } catch (IllegalArgumentException error) { NativeKitWebPlatformPlugin.fail(call, "TYPE", "data must be bytes"); return; }
        port.writer.execute(() -> {
            UsbDeviceConnection connection = port.connection;
            if (!port.open || connection == null) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "The port is closed."); return; }
            int max = Math.max(64, port.layout.out.getMaxPacketSize() * 64);
            int offset = 0;
            while (offset < data.length) {
                int length = Math.min(max, data.length - offset);
                byte[] chunk = Arrays.copyOfRange(data, offset, offset + length);
                int sent = connection.bulkTransfer(port.layout.out, chunk, length, TIMEOUT_MS);
                if (sent < 0) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "Failed to write to the serial port."); return; }
                offset += sent;
            }
            JSObject out = new JSObject();
            out.put("written", data.length);
            call.resolve(out);
        });
    }

    static void setSignals(PluginCall call) {
        Port port = port(call);
        if (port == null) return;
        synchronized (port) {
            if (!port.open) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "The port is closed."); return; }
            if (call.getData().has("dataTerminalReady")) port.dtr = Boolean.TRUE.equals(call.getBoolean("dataTerminalReady"));
            if (call.getData().has("requestToSend")) port.rts = Boolean.TRUE.equals(call.getBoolean("requestToSend"));
            boolean ok = lineState(port);
            if (call.getData().has("break")) ok = control(port, SEND_BREAK, Boolean.TRUE.equals(call.getBoolean("break")) ? 0xffff : 0, null) && ok;
            if (!ok) { NativeKitWebPlatformPlugin.fail(call, "NETWORK", "Failed to set control signals."); return; }
        }
        call.resolve();
    }

    /**
     * Stop order matters: a bulkTransfer still running on a closed UsbDeviceConnection crashes
     * natively. So: stop flag, interrupt and join the reader, drain the writer, release the
     * interfaces, then close.
     */
    private static void closePort(Port port) {
        Thread reader;
        UsbDeviceConnection connection;
        synchronized (port) {
            port.stopping = true;
            port.open = false;
            reader = port.reader;
            port.reader = null;
            connection = port.connection;
        }
        if (reader != null && reader != Thread.currentThread()) {
            reader.interrupt();
            try { reader.join(READER_JOIN_MS); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }
        // Writes already queued finish (or fail on !open) before the connection goes away.
        try { port.writer.submit(() -> { }).get(TIMEOUT_MS + 500L, java.util.concurrent.TimeUnit.MILLISECONDS); } catch (Exception ignored) { }
        synchronized (port) {
            if (port.connection != connection) return;
            port.connection = null;
            if (connection != null) {
                try {
                    if (port.layout != null) {
                        connection.releaseInterface(port.layout.data);
                        connection.releaseInterface(port.layout.control);
                    }
                } catch (Exception ignored) { }
                connection.close();
            }
        }
    }

    static void close(PluginCall call) {
        Port port = port(call);
        if (port == null) return;
        if (!port.open) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "The port is already closed."); return; }
        closePort(port);
        call.resolve();
    }

    static void forget(PluginCall call) {
        Port port = port(call);
        if (port == null) return;
        closePort(port);
        ports.remove(port.id);
        port.writer.shutdown();
        call.resolve();
    }

    /** Closes every port the session holds (null: every session). */
    static void release(String sessionId) {
        for (Port port : new ArrayList<>(ports.values())) {
            if (sessionId != null && !sessionId.equals(port.sessionId)) continue;
            closePort(port);
            ports.remove(port.id);
            port.writer.shutdown();
        }
    }
}
