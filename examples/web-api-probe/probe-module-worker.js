// Module dedicated worker (new Worker(url, { type: 'module' })) with a static import.
import { greeting } from './probe-module-dep.js';

self.onmessage = () => self.postMessage({ ok: true, value: greeting('module worker') });
