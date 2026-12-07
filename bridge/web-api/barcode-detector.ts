/**
 * Item 14: BarcodeDetector (Shape Detection API) backed by ML Kit barcode scanning.
 *
 * A real BarcodeDetector wins. The shim draws the image source into a canvas in the page,
 * encodes it as JPEG and the host process scans it (ML Kit, bundled model).
 */
import { requireSession, webApiError, webPlatformPlugin, type WebApiFeature } from './types';

export const BARCODE_FORMATS = ['aztec', 'code_128', 'code_39', 'code_93', 'codabar', 'data_matrix', 'ean_13', 'ean_8', 'itf', 'pdf417', 'qr_code', 'upc_a', 'upc_e'] as const;
const MAX_IMAGE_BASE64 = 8 * 1024 * 1024 * 4 / 3 + 4;

function point(value: any): { x: number; y: number } {
  const x = Number(value?.x); const y = Number(value?.y);
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
}

export function normalizeBarcodes(raw: any): Array<{ rawValue: string; format: string; boundingBox: { x: number; y: number; width: number; height: number }; cornerPoints: Array<{ x: number; y: number }> }> {
  const list = Array.isArray(raw?.barcodes) ? raw.barcodes : [];
  return list.filter((item: any) => (BARCODE_FORMATS as readonly string[]).includes(item?.format)).slice(0, 100).map((item: any) => {
    const box = item?.boundingBox ?? {};
    const width = Number(box.width); const height = Number(box.height);
    return {
      rawValue: String(item.rawValue ?? '').slice(0, 64 * 1024),
      format: String(item.format),
      boundingBox: { ...point(box), width: Number.isFinite(width) ? width : 0, height: Number.isFinite(height) ? height : 0 },
      cornerPoints: (Array.isArray(item.cornerPoints) ? item.cornerPoints : []).slice(0, 4).map(point),
    };
  });
}

export const barcodeDetectorFeature: WebApiFeature = {
  id: 'barcodeDetector',
  shims: ['BarcodeDetector'],
  methods: () => ({
    'barcodeDetector.detect': {
      capability: 'barcodeDetector',
      run: async (context, [options]) => {
        requireSession(context);
        const image = String(options?.image ?? '');
        if (!image || image.length > MAX_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) throw webApiError('TYPE', 'Invalid image');
        const formats = (Array.isArray(options?.formats) ? options.formats : []).map(String).filter((format: string) => (BARCODE_FORMATS as readonly string[]).includes(format));
        return { barcodes: normalizeBarcodes(await webPlatformPlugin().barcodeDetect({ image, formats })) };
      },
    },
  }),
  shim: String.raw`
    if (typeof window.BarcodeDetector !== 'function') {
      const FORMATS = ['aztec', 'code_128', 'code_39', 'code_93', 'codabar', 'data_matrix', 'ean_13', 'ean_8', 'itf', 'pdf417', 'qr_code', 'upc_a', 'upc_e'];
      const ALL = FORMATS.concat(['unknown']);
      const makeCanvas = (width, height) => {
        if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
        const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; return canvas;
      };
      const encode = async (canvas) => {
        let blob;
        if (typeof canvas.convertToBlob === 'function') blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
        else blob = await new Promise((resolve, reject) => { try { canvas.toBlob(resolve, 'image/jpeg', 0.92); } catch (error) { reject(error); } });
        if (!blob) throw dom('InvalidStateError', 'The image could not be encoded');
        return bytesToB64(new Uint8Array(await blob.arrayBuffer()));
      };
      const draw = (source, width, height) => {
        const canvas = makeCanvas(width, height);
        const context = canvas.getContext('2d');
        if (source instanceof ImageData) context.putImageData(source, 0, 0); else context.drawImage(source, 0, 0, width, height);
        return canvas;
      };
      // Returns base64 JPEG of the source, or null when the source has no pixels yet (spec: resolve []).
      const imageOf = async (source) => {
        if (source == null) throw new TypeError("Failed to execute 'detect' on 'BarcodeDetector': The provided value is not of type 'ImageBitmapSource'.");
        try {
          if (typeof Blob !== 'undefined' && source instanceof Blob) {
            const bitmap = await createImageBitmap(source).catch(() => { throw dom('InvalidStateError', 'The image could not be decoded'); });
            return encode(draw(bitmap, bitmap.width, bitmap.height));
          }
          if (typeof ImageData !== 'undefined' && source instanceof ImageData) return source.width && source.height ? encode(draw(source, source.width, source.height)) : null;
          if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
            if (source.readyState < 2 || !source.videoWidth) return null;
            return encode(draw(source, source.videoWidth, source.videoHeight));
          }
          if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
            if (!source.complete || !source.naturalWidth) { if (source.complete && source.src) throw dom('InvalidStateError', 'The image is broken'); return null; }
            return encode(draw(source, source.naturalWidth, source.naturalHeight));
          }
          if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) {
            if (!source.width || !source.height) return null;
            return encode(source);
          }
          if (typeof OffscreenCanvas !== 'undefined' && source instanceof OffscreenCanvas) {
            if (!source.width || !source.height) return null;
            return encode(draw(source, source.width, source.height));
          }
          if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
            if (!source.width || !source.height) throw dom('InvalidStateError', 'The ImageBitmap is detached');
            return encode(draw(source, source.width, source.height));
          }
          if (typeof SVGImageElement !== 'undefined' && source instanceof SVGImageElement) {
            const bitmap = await createImageBitmap(source);
            return encode(draw(bitmap, bitmap.width, bitmap.height));
          }
          if (typeof VideoFrame !== 'undefined' && source instanceof VideoFrame) {
            return encode(draw(source, source.displayWidth, source.displayHeight));
          }
        } catch (error) {
          if (error && error.name === 'SecurityError') throw dom('SecurityError', 'The image is tainted by cross-origin data.');
          throw error;
        }
        throw new TypeError("Failed to execute 'detect' on 'BarcodeDetector': The provided value is not of type 'ImageBitmapSource'.");
      };
      const DOMRectRO = typeof DOMRectReadOnly === 'function' ? DOMRectReadOnly : null;
      class BarcodeDetector {
        constructor(options = {}) {
          let formats = null;
          if (options && options.formats !== undefined) {
            formats = Array.from(options.formats, String);
            if (!formats.length) throw new TypeError("Failed to construct 'BarcodeDetector': Hint option provided, but is empty.");
            for (const format of formats) if (!ALL.includes(format) || format === 'unknown') throw new TypeError("Failed to construct 'BarcodeDetector': The provided value '" + format + "' is not a valid enum value of type BarcodeFormat.");
          }
          this.__formats = formats;
        }
        static getSupportedFormats() { return Promise.resolve(FORMATS.slice()); }
        detect(image) {
          return Promise.resolve().then(async () => {
            const data = await imageOf(image);
            if (!data) return [];
            const result = await callDom('barcodeDetector.detect', [{ image: data, formats: this.__formats || [] }], 'NotSupportedError');
            return (result && result.barcodes || []).map((item) => {
              const box = item.boundingBox || {};
              return {
                rawValue: item.rawValue,
                format: item.format,
                boundingBox: DOMRectRO ? new DOMRectRO(box.x, box.y, box.width, box.height) : { x: box.x, y: box.y, width: box.width, height: box.height, top: box.y, left: box.x, right: box.x + box.width, bottom: box.y + box.height },
                cornerPoints: Object.freeze((item.cornerPoints || []).map((p) => Object.freeze({ x: p.x, y: p.y }))),
              };
            });
          });
        }
      }
      define(window, 'BarcodeDetector', BarcodeDetector);
    }`,
};
