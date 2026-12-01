/** In-memory fs adapter for nk-sharded-store tests, with failure injection. */
export function memoryFs(options: { now?: () => number } = {}) {
  const files = new Map<string, { text: string; mtime: number }>();
  const now = options.now ?? (() => 0);
  const log: string[] = [];
  let failWrites: ((path: string, count: number) => boolean) | undefined;
  let writeCount = 0;
  let corruptReads: ((path: string) => string | undefined) | undefined;
  const fs = {
    read: async (path: string) => {
      const file = files.get(path);
      if (!file) return null;
      const override = corruptReads?.(path);
      return override ?? file.text;
    },
    write: async (path: string, text: string) => {
      writeCount++;
      log.push(`write ${path}`);
      if (failWrites?.(path, writeCount)) throw new Error('Sandbox filesystem quota exceeded');
      files.set(path, { text, mtime: now() });
    },
    remove: async (path: string) => { log.push(`remove ${path}`); files.delete(path); },
    list: async (dir: string) => {
      const prefix = `${dir}/`;
      return Array.from(files.entries())
        .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
        .map(([path, file]) => ({ name: path.slice(prefix.length), mtime: file.mtime }));
    },
  };
  return {
    fs,
    files,
    log,
    failWrites: (fn?: (path: string, count: number) => boolean) => { failWrites = fn; writeCount = 0; },
    corruptReads: (fn?: (path: string) => string | undefined) => { corruptReads = fn; },
  };
}
