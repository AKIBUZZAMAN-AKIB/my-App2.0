// my-NoteBook native build for my-App2.0
//
//   npm run build:native  ->  ../../../www/my-note.html + ../../../www/my-note-app/
//
//   www/my-note.html                  small HTML shell (minified), first paint
//   www/my-note-app/assets/*.js       entry + lazy chunks (ES modules, minified)
//   www/my-note-app/assets/*.css      styles (minified)
//   www/my-note-app/assets/*.wasm     SQLite engine, loaded from https://localhost
//
// Every file is a real file served by the app (no base64 / blob: packing):
// Capacitor's patched fetch sends any URL that is not under the app's own
// https://localhost/ to native HTTP, which cannot read blob: URLs. That was
// the "TypeError: Failed to fetch" in the app.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const wwwDir = path.resolve(
  process.env.NOTEBOOK_WWW || path.join(root, "../../../www")
);
const ASSET_DIR = "my-note-app";
const outDir = path.join(wwwDir, ASSET_DIR);

execSync("npx vite build", {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    PLATFORM: "web",
    NODE_ENV: "production",
    NOTEBOOK_OUT: outDir
  }
});

const built = path.join(outDir, "index.html");
let html = fs.readFileSync(built, "utf8");
// paths relative to www/ instead of www/my-note-app/
html = html.replace(
  /(\s(?:src|href|content)=")\.\/(?!\/)/g,
  `$1./${ASSET_DIR}/`
);
// light minification: comments and whitespace between tags
html = html
  .replace(/<!--(?!\[if)[\s\S]*?-->/g, "")
  .replace(/>\s+</g, "><")
  .replace(/\n\s*/g, "\n")
  .trim();
fs.writeFileSync(path.join(wwwDir, "my-note.html"), html);
fs.rmSync(built);

for (const leftover of ["stats.html"]) {
  fs.rmSync(path.join(outDir, leftover), { force: true });
}
for (const file of fs.readdirSync(outDir, { recursive: true })) {
  if (String(file).endsWith(".map")) fs.rmSync(path.join(outDir, String(file)));
}
console.log(`my-note.html -> ${path.join(wwwDir, "my-note.html")}`);
