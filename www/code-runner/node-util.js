/*
 * util.format / util.inspect for the JS worker's console and `node:util`.
 * Close enough to Node's output for logs and REPL echo; not byte-for-byte.
 */
const MAX_DEPTH = 2;
const MAX_ITEMS = 100;

function isPlainKey(key) {
  return /^[A-Za-z_$][\w$]*$/.test(key);
}

function quote(str) {
  return `'${str.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
}

export function inspect(value, opts = {}) {
  const depth = typeof opts.depth === 'number' ? opts.depth : (opts.depth === null ? Infinity : MAX_DEPTH);
  const seen = new Set();
  return fmt(value, depth, 0, seen, true);
}
inspect.custom = Symbol.for('nodejs.util.inspect.custom');

function fmt(value, depth, level, seen, top) {
  const type = typeof value;
  if (value === null) return 'null';
  if (type === 'undefined') return 'undefined';
  if (type === 'string') return top ? quote(value) : quote(value);
  if (type === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (type === 'bigint') return `${value}n`;
  if (type === 'boolean') return String(value);
  if (type === 'symbol') return value.toString();
  if (type === 'function') {
    const name = value.name ? `: ${value.name}` : ' (anonymous)';
    return /^class\s/.test(Function.prototype.toString.call(value)) ? `[class ${value.name || '(anonymous)'}]` : `[Function${name}]`;
  }
  if (typeof value[inspect.custom] === 'function') {
    try { return String(value[inspect.custom](depth - level, {}, inspect)); } catch { /* fall through */ }
  }
  if (seen.has(value)) return '[Circular *1]';
  if (value instanceof Error) {
    const stack = value.stack && String(value.stack).includes(value.message) ? value.stack : `${value.name}: ${value.message}`;
    return String(stack);
  }
  if (value instanceof Date) return isNaN(value) ? 'Invalid Date' : value.toISOString();
  if (value instanceof RegExp) return String(value);
  if (typeof Promise !== 'undefined' && value instanceof Promise) return 'Promise { <pending> }';
  if (typeof WeakMap !== 'undefined' && value instanceof WeakMap) return 'WeakMap { <items unknown> }';
  if (typeof WeakSet !== 'undefined' && value instanceof WeakSet) return 'WeakSet { <items unknown> }';
  const indent = '  '.repeat(level + 1);
  const closeIndent = '  '.repeat(level);
  const wrap = (open, items, close, prefix = '') => {
    if (!items.length) return `${prefix}${open}${close}`;
    const flat = `${prefix}${open} ${items.join(', ')} ${close}`;
    if (flat.length <= 72 && !flat.includes('\n')) return flat;
    return `${prefix}${open}\n${indent}${items.join(`,\n${indent}`)}\n${closeIndent}${close}`;
  };
  if (level > depth) {
    if (Array.isArray(value)) return '[Array]';
    return `[${value.constructor && value.constructor.name ? value.constructor.name : 'Object'}]`;
  }
  seen.add(value);
  try {
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
      const name = value.constructor.name;
      const items = Array.from(value.slice(0, MAX_ITEMS), (v) => (name === 'Buffer' ? v.toString(16).padStart(2, '0') : String(v)));
      if (value.length > MAX_ITEMS) items.push(`... ${value.length - MAX_ITEMS} more items`);
      if (name === 'Buffer') return `<Buffer ${items.join(' ')}>`;
      return wrap('[', items, ']', `${name}(${value.length}) `);
    }
    if (value instanceof ArrayBuffer) return `ArrayBuffer { byteLength: ${value.byteLength} }`;
    if (Array.isArray(value)) {
      const items = [];
      for (let i = 0; i < Math.min(value.length, MAX_ITEMS); i++) items.push(i in value ? fmt(value[i], depth, level + 1, seen) : '<empty>');
      if (value.length > MAX_ITEMS) items.push(`... ${value.length - MAX_ITEMS} more items`);
      return wrap('[', items, ']');
    }
    if (value instanceof Map) {
      const items = [];
      for (const [k, v] of value) { if (items.length >= MAX_ITEMS) break; items.push(`${fmt(k, depth, level + 1, seen)} => ${fmt(v, depth, level + 1, seen)}`); }
      return wrap('{', items, '}', `Map(${value.size}) `);
    }
    if (value instanceof Set) {
      const items = [];
      for (const v of value) { if (items.length >= MAX_ITEMS) break; items.push(fmt(v, depth, level + 1, seen)); }
      return wrap('{', items, '}', `Set(${value.size}) `);
    }
    const keys = Object.keys(value);
    const items = keys.slice(0, MAX_ITEMS).map((key) => {
      let v;
      try { v = value[key]; } catch (error) { v = `[Getter threw: ${error && error.message}]`; }
      return `${isPlainKey(key) ? key : quote(key)}: ${fmt(v, depth, level + 1, seen)}`;
    });
    if (keys.length > MAX_ITEMS) items.push(`... ${keys.length - MAX_ITEMS} more items`);
    const proto = Object.getPrototypeOf(value);
    const ctor = proto && proto.constructor && proto.constructor.name;
    const prefix = proto === null ? '[Object: null prototype] ' : (ctor && ctor !== 'Object' ? `${ctor} ` : '');
    return wrap('{', items, '}', prefix);
  } finally {
    seen.delete(value);
  }
}

export function format(...args) {
  if (!args.length) return '';
  const first = args[0];
  let out = '';
  let rest = args;
  if (typeof first === 'string') {
    rest = args.slice(1);
    let i = 0;
    out = first.replace(/%[sdifjoOc%]/g, (token) => {
      if (token === '%%') return '%';
      if (i >= rest.length) return token;
      const arg = rest[i++];
      switch (token) {
        case '%s': return typeof arg === 'string' ? arg : (typeof arg === 'object' && arg !== null ? inspect(arg, { depth: 1 }) : String(arg));
        case '%d': return typeof arg === 'bigint' ? `${arg}n` : String(Number(arg));
        case '%i': return String(parseInt(arg, 10));
        case '%f': return String(parseFloat(arg));
        case '%j': try { return JSON.stringify(arg); } catch { return '[Circular]'; }
        case '%o': case '%O': return inspect(arg, { depth: 4 });
        case '%c': return '';
        default: return token;
      }
    });
    rest = rest.slice(i);
  } else {
    out = inspect(first);
    rest = args.slice(1);
  }
  for (const arg of rest) out += ' ' + (typeof arg === 'string' ? arg : inspect(arg));
  return out;
}

export function promisify(fn) {
  if (typeof fn !== 'function') throw new TypeError('promisify expects a function');
  if (fn[promisify.custom]) return fn[promisify.custom];
  return function promisified(...args) {
    return new Promise((resolve, reject) => {
      fn.call(this, ...args, (err, ...values) => (err ? reject(err) : resolve(values.length > 1 ? values : values[0])));
    });
  };
}
promisify.custom = Symbol.for('nodejs.util.promisify.custom');

export function callbackify(fn) {
  return function callbackified(...args) {
    const cb = args.pop();
    fn.apply(this, args).then((v) => cb(null, v), (e) => cb(e));
  };
}

export function inherits(ctor, superCtor) {
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
  Object.setPrototypeOf(ctor, superCtor);
  ctor.super_ = superCtor;
}

export function deprecate(fn) { return fn; }

export function isDeepStrictEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Map || a instanceof Set) {
    if (a.size !== b.size) return false;
    return isDeepStrictEqual([...a], [...b]);
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && isDeepStrictEqual(a[k], b[k]));
}

export const types = {
  isPromise: (v) => v instanceof Promise,
  isDate: (v) => v instanceof Date,
  isRegExp: (v) => v instanceof RegExp,
  isMap: (v) => v instanceof Map,
  isSet: (v) => v instanceof Set,
  isTypedArray: (v) => ArrayBuffer.isView(v) && !(v instanceof DataView),
  isUint8Array: (v) => v instanceof Uint8Array,
  isArrayBuffer: (v) => v instanceof ArrayBuffer,
  isAnyArrayBuffer: (v) => v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer),
  isAsyncFunction: (v) => typeof v === 'function' && v.constructor && v.constructor.name === 'AsyncFunction',
  isGeneratorFunction: (v) => typeof v === 'function' && v.constructor && /GeneratorFunction/.test(v.constructor.name),
  isNativeError: (v) => v instanceof Error,
  isProxy: () => false,
};

export function stripVTControlCharacters(str) {
  return String(str).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

export function styleText(_format, text) { return text; }

export function parseArgs({ args = [], options = {}, allowPositionals = true } = {}) {
  const values = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const [name, inline] = arg.slice(2).split('=');
      const spec = options[name] || {};
      if (spec.type === 'string') values[name] = inline !== undefined ? inline : args[++i];
      else values[name] = true;
    } else if (arg.startsWith('-') && arg.length > 1) {
      const short = arg.slice(1);
      const name = Object.keys(options).find((k) => options[k].short === short) || short;
      const spec = options[name] || {};
      values[name] = spec.type === 'string' ? args[++i] : true;
    } else if (allowPositionals) positionals.push(arg);
  }
  return { values, positionals };
}

const util = {
  format, inspect, promisify, callbackify, inherits, deprecate, isDeepStrictEqual, types,
  stripVTControlCharacters, styleText, parseArgs,
  TextEncoder, TextDecoder,
  isArray: Array.isArray,
  isString: (v) => typeof v === 'string',
  isFunction: (v) => typeof v === 'function',
  isObject: (v) => v !== null && typeof v === 'object',
  debuglog: () => () => {},
};
export default util;
