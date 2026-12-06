package dev.nativekit.isolatedbrowser;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Point;
import android.graphics.Rect;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.google.mlkit.vision.barcode.BarcodeScanner;
import com.google.mlkit.vision.barcode.BarcodeScannerOptions;
import com.google.mlkit.vision.barcode.BarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import com.google.mlkit.vision.common.InputImage;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Item 14: BarcodeDetector backed by ML Kit barcode scanning (bundled model) in the host
 * process. Host JS sends the frame as JPEG / PNG bytes (Base64) and the formats to look for.
 */
final class WebBarcode {
    private static final int MAX_IMAGE_BYTES = 8 * 1024 * 1024;
    private static final int MAX_SIDE = 2048;
    static final Map<String, Integer> FORMATS = new LinkedHashMap<>();
    static {
        FORMATS.put("aztec", Barcode.FORMAT_AZTEC);
        FORMATS.put("code_128", Barcode.FORMAT_CODE_128);
        FORMATS.put("code_39", Barcode.FORMAT_CODE_39);
        FORMATS.put("code_93", Barcode.FORMAT_CODE_93);
        FORMATS.put("codabar", Barcode.FORMAT_CODABAR);
        FORMATS.put("data_matrix", Barcode.FORMAT_DATA_MATRIX);
        FORMATS.put("ean_13", Barcode.FORMAT_EAN_13);
        FORMATS.put("ean_8", Barcode.FORMAT_EAN_8);
        FORMATS.put("itf", Barcode.FORMAT_ITF);
        FORMATS.put("pdf417", Barcode.FORMAT_PDF417);
        FORMATS.put("qr_code", Barcode.FORMAT_QR_CODE);
        FORMATS.put("upc_a", Barcode.FORMAT_UPC_A);
        FORMATS.put("upc_e", Barcode.FORMAT_UPC_E);
    }

    private WebBarcode() {}

    static void formats(PluginCall call) {
        JSObject out = new JSObject();
        out.put("formats", new JSArray(FORMATS.keySet()));
        call.resolve(out);
    }

    static void detect(PluginCall call) {
        String image = call.getString("image", "");
        JSArray requested = call.getArray("formats", new JSArray());
        if (image == null || image.isEmpty() || image.length() > MAX_IMAGE_BYTES * 4 / 3 + 4) { NativeKitWebPlatformPlugin.fail(call, "TYPE", "Invalid image"); return; }
        new Thread(() -> {
            try {
                byte[] bytes = Base64.decode(image, Base64.DEFAULT);
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "The image could not be decoded"); return; }
                int sample = 1;
                while (bounds.outWidth / sample > MAX_SIDE || bounds.outHeight / sample > MAX_SIDE) sample *= 2;
                BitmapFactory.Options options = new BitmapFactory.Options();
                options.inSampleSize = sample;
                Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
                if (bitmap == null) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "The image could not be decoded"); return; }
                final float scale = sample;
                int first = 0;
                int more = 0;
                boolean any = false;
                for (int i = 0; i < requested.length(); i++) {
                    Integer format = FORMATS.get(requested.optString(i, ""));
                    if (format == null) continue;
                    if (!any) { first = format; any = true; } else more |= format;
                }
                BarcodeScannerOptions.Builder builder = new BarcodeScannerOptions.Builder();
                if (any) builder.setBarcodeFormats(first, more);
                else builder.setBarcodeFormats(Barcode.FORMAT_ALL_FORMATS);
                BarcodeScanner scanner = BarcodeScanning.getClient(builder.build());
                scanner.process(InputImage.fromBitmap(bitmap, 0))
                    .addOnSuccessListener(barcodes -> {
                        JSArray list = new JSArray();
                        for (Barcode barcode : barcodes) {
                            String name = nameOf(barcode.getFormat());
                            if (name == null) continue;
                            JSObject item = new JSObject();
                            item.put("rawValue", barcode.getRawValue() == null ? "" : barcode.getRawValue());
                            item.put("format", name);
                            Rect box = barcode.getBoundingBox();
                            JSObject rect = new JSObject();
                            if (box != null) { rect.put("x", box.left * scale); rect.put("y", box.top * scale); rect.put("width", box.width() * scale); rect.put("height", box.height() * scale); }
                            else { rect.put("x", 0); rect.put("y", 0); rect.put("width", 0); rect.put("height", 0); }
                            item.put("boundingBox", rect);
                            JSArray corners = new JSArray();
                            Point[] points = barcode.getCornerPoints();
                            if (points != null) for (Point point : points) { JSObject p = new JSObject(); p.put("x", point.x * scale); p.put("y", point.y * scale); corners.put(p); }
                            item.put("cornerPoints", corners);
                            list.put(item);
                        }
                        JSObject out = new JSObject();
                        out.put("barcodes", list);
                        call.resolve(out);
                        scanner.close();
                        bitmap.recycle();
                    })
                    .addOnFailureListener(error -> {
                        NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "Barcode detection failed: " + error.getMessage());
                        scanner.close();
                        bitmap.recycle();
                    });
            } catch (Throwable error) {
                NativeKitWebPlatformPlugin.fail(call, "OPERATION", "Barcode detection failed");
            }
        }, "nk-barcode").start();
    }

    private static String nameOf(int format) {
        for (Map.Entry<String, Integer> entry : FORMATS.entrySet()) if (entry.getValue() == format) return entry.getKey();
        return null;
    }
}
