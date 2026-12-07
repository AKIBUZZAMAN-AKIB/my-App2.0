'use strict';
// Classic dedicated worker for the runtime rows of the Web API Probe (WEB_API_TODO.md items 20-25).
// Also loaded as a SharedWorker when the renderer really has one (it is never faked).
const reply = (target, message) => target.postMessage(message);

const handle = (data, target) => {
  switch (data && data.mode) {
    case 'ping':
      reply(target, { ok: true, value: 'pong from ' + (typeof importScripts === 'function' ? 'classic' : 'module') + ' worker' });
      break;
    case 'transfer': {
      // Transferable: the ArrayBuffer arrives here and is moved back without a copy.
      const buffer = data.buffer;
      const view = new Uint8Array(buffer);
      view[0] = 42;
      target.postMessage({ ok: true, value: buffer.byteLength, buffer }, [buffer]);
      break;
    }
    case 'port-a':
      // Worker-to-worker: send through the MessagePort the page handed over.
      data.port.postMessage('hello from worker A');
      reply(target, { ok: true, value: 'sent' });
      break;
    case 'port-b':
      data.port.onmessage = (event) => reply(target, { ok: true, value: 'worker B got: ' + event.data });
      break;
    case 'atomics': {
      // Atomics.wait blocks a worker until the page stores 1 and notifies (needs crossOriginIsolated).
      const cells = new Int32Array(data.sab);
      reply(target, { ok: true, value: 'waiting' });
      const outcome = Atomics.wait(cells, 0, 0, 3000);
      reply(target, { ok: outcome === 'ok', value: 'Atomics.wait -> ' + outcome });
      break;
    }
    case 'wasm-thread':
      // WASM thread: the same shared WebAssembly.Memory, atomic increments from this worker.
      WebAssembly.instantiate(new Uint8Array(data.bytes), { env: { mem: data.memory } }).then(({ instance }) => {
        for (let i = 0; i < data.count; i++) instance.exports.inc();
        reply(target, { ok: true, value: 'worker incremented ' + data.count });
      }, (error) => reply(target, { ok: false, value: String(error && error.message || error) }));
      break;
    case 'offscreen': {
      const context = data.canvas.getContext('2d');
      context.fillStyle = '#5fd38d';
      context.fillRect(0, 0, data.canvas.width, data.canvas.height);
      reply(target, { ok: true, value: 'drew ' + data.canvas.width + 'x' + data.canvas.height + ' in a worker' });
      break;
    }
    default:
      reply(target, { ok: false, value: 'unknown mode' });
  }
};

self.onmessage = (event) => handle(event.data, self);
// SharedWorker entry point: one port per connecting page.
self.onconnect = (event) => {
  const port = event.ports[0];
  port.onmessage = (message) => handle(message.data, port);
};
