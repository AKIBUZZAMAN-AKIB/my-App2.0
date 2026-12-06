/**
 * Page-side helpers shared by every web API shim (runs inside the shim IIFE, after the
 * NativeKit bootstrap). Keeps the standard behaviour in one place:
 * - dom(name, message): a real DOMException with a standard name.
 * - requireActivation(api): NotAllowedError without transient user activation.
 * - toDom(error): broker / native error codes -> DOMException names; policy refusals are
 *   NotAllowedError, origin refusals SecurityError, and a DOMException passes through.
 * - permission(name, capability, policyKey): registers a permission name so
 *   navigator.permissions.query() reports the TRUE policy state (allow -> granted,
 *   block or disabled app -> denied, ask -> prompt) read from NativeKit.capabilities().
 */
export const WEB_API_PRELUDE = String.raw`
    const kit = () => window.NativeKit;
    const dom = (name, message) => { try { return new DOMException(message, name); } catch { return Object.assign(new Error(message), { name }); } };
    const define = (owner, key, value) => { try { Object.defineProperty(owner, key, { value, configurable: true, writable: true, enumerable: false }); } catch {} };
    const getter = (owner, key, get) => { try { Object.defineProperty(owner, key, { get, configurable: true, enumerable: true }); } catch {} };
    const hasActivation = () => !navigator.userActivation || navigator.userActivation.isActive === true;
    const requireActivation = (api) => { if (!hasActivation()) throw dom('NotAllowedError', api + ' requires transient user activation'); };
    const isTop = () => { try { return window.top === window; } catch { return false; } };
    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const DOM_NAMES = new Set(['NotAllowedError', 'AbortError', 'NotSupportedError', 'InvalidStateError', 'SecurityError', 'NotFoundError', 'NetworkError', 'NotReadableError', 'DataError', 'TypeMismatchError', 'QuotaExceededError', 'OperationError', 'InvalidModificationError', 'NoModificationAllowedError', 'SyntaxError', 'TimeoutError']);
    const CODE_NAMES = {
      POLICY_DENIED: 'NotAllowedError', PERMISSION_DENIED: 'NotAllowedError', NOT_ALLOWED: 'NotAllowedError', RATE_LIMITED: 'NotAllowedError', USER_DENIED: 'NotAllowedError',
      SECURITY_ORIGIN: 'SecurityError', SECURITY: 'SecurityError', ABORTED: 'AbortError', CANCELED: 'AbortError', CANCELLED: 'AbortError',
      NOT_SUPPORTED: 'NotSupportedError', UNAVAILABLE: 'InvalidStateError', INVALID_STATE: 'InvalidStateError', NOT_FOUND: 'NotFoundError', NETWORK: 'NetworkError',
      NOT_READABLE: 'NotReadableError', DATA: 'DataError', TYPE_MISMATCH: 'TypeMismatchError', QUOTA: 'QuotaExceededError', OPERATION: 'OperationError', TIMEOUT: 'TimeoutError',
      INVALID_MODIFICATION: 'InvalidModificationError', NO_MODIFICATION: 'NoModificationAllowedError',
    };
    const toDom = (error, fallback) => {
      if (error instanceof TypeError) return error;
      if (error && DOM_NAMES.has(error.name)) return error instanceof DOMException ? error : dom(error.name, error.message || error.name);
      const code = error && typeof error.code === 'string' ? error.code : '';
      if (code === 'TYPE') return new TypeError((error && error.message) || 'Invalid argument');
      const name = CODE_NAMES[code] || fallback || 'NotAllowedError';
      return dom(name, (error && error.message) || name);
    };
    const call = (path, ...args) => Promise.resolve().then(() => kit().call(path, ...args));
    const callDom = (path, args, fallback) => call(path, ...(args || [])).catch((error) => { throw toDom(error, fallback); });
    const fire = (target, type, init, EventClass) => {
      const event = EventClass ? new EventClass(type, init) : Object.assign(new Event(type), init || {});
      const handler = target['on' + type];
      if (typeof handler === 'function') { try { handler.call(target, event); } catch (error) { setTimeout(() => { throw error; }); } }
      target.dispatchEvent(event);
      return event;
    };
    const abortReason = (signal) => signal && signal.reason !== undefined ? signal.reason : dom('AbortError', 'The operation was aborted');
    const b64ToBytes = (b64) => { const s = atob(String(b64 || '')); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };
    const bytesToB64 = (bytes) => { const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes); let s = ''; for (let i = 0; i < view.length; i += 0x8000) s += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000)); return btoa(s); };
    const toBytes = async (data) => {
      if (data == null) throw new TypeError('No data');
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
      if (typeof data === 'string') return new TextEncoder().encode(data);
      throw new TypeError('Unsupported data type');
    };

    // navigator.permissions.query(): true policy state for the names the shims register.
    const permissionNames = new Map();
    const decisionState = (caps, capability, key) => {
      if (!caps || caps.appEnabled === false) return 'denied';
      const method = key && caps.methodDecisions ? caps.methodDecisions[key] : undefined;
      const decision = method || (caps.capabilityDecisions || {})[capability];
      return decision === 'allow' ? 'granted' : decision === 'block' ? 'denied' : 'prompt';
    };
    const permissionState = (capability, key) => Promise.resolve().then(() => kit().capabilities()).then((caps) => decisionState(caps, capability, key), () => 'denied');
    class NKPermissionStatus extends EventTarget {
      constructor(name, state) { super(); define(this, 'name', name); this.__state = state; this.onchange = null; }
      get state() { return this.__state; }
    }
    const permission = (name, capability, key) => {
      permissionNames.set(name, { capability, key });
      let permissions = navigator.permissions;
      if (!permissions) { permissions = {}; try { Object.defineProperty(Navigator.prototype, 'permissions', { get: () => permissions, configurable: true }); } catch {} }
      if (permissions.__nativeKitQuery) return;
      const original = typeof permissions.query === 'function' ? permissions.query.bind(permissions) : null;
      const query = function query(descriptor) {
        if (!descriptor || typeof descriptor !== 'object' || typeof descriptor.name !== 'string') return Promise.reject(new TypeError("Failed to execute 'query' on 'Permissions': required member name is undefined."));
        const entry = permissionNames.get(descriptor.name);
        if (entry) return permissionState(entry.capability, entry.key).then((state) => new NKPermissionStatus(descriptor.name, state));
        return original ? original(descriptor) : Promise.reject(new TypeError('The provided value is not a valid PermissionName.'));
      };
      define(permissions, 'query', query);
      define(permissions, '__nativeKitQuery', true);
    };
`;
