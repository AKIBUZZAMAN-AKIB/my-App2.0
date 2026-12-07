// Production minification of the staged web output (app-size branch).
//
// Runs on the COPY in the staging directory only (.nativekit/staged-www), never
// on www/ itself: the source files and their comments stay exactly as written.
// Only the packaged app gets the minified files.
//
// What it does:
//  - .js files: esbuild minify (whitespace, syntax, local identifiers). Top-level
//    names, exports and function names (keepNames) are preserved, so globals the
//    pages and native bridges call by name keep working. Comments are dropped,
//    legal/license comments (/*! ... */, @license, @preserve) are kept.
//  - .css files: esbuild CSS minify.
//  - .html files: inline <script> (classic or module JavaScript only) and <style>
//    blocks are minified the same way, and HTML comments outside script, style,
//    pre and textarea are removed. Markup and whitespace are otherwise untouched.
//  - No source maps are written or referenced.
//
// Left alone on purpose:
//  - Mini-app bundles: every sub-directory that has its own index.html
//    (my-note-app, calendar-app, ...). They are already production builds.
//  - runners/ (background runner JS engine) and fonts/.
//  - Already minified files (*.min.js, *.min.css).
// Any file esbuild cannot parse is left exactly as it was.
import fs from 'node:fs/promises';
import path from 'node:path';
import { transform } from 'esbuild';

const SKIP_DIRS = new Set(['runners', 'fonts', 'node_modules']);
const JS_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module', 'text/ecmascript', 'application/ecmascript']);

const jsOptions = (loader = 'js') => ({
  loader,
  minify: true,
  keepNames: true,
  legalComments: 'inline',
  sourcemap: false,
  charset: 'utf8',
});

async function minifyJs(code) {
  try {
    const out = await transform(code, jsOptions('js'));
    return out.code;
  } catch {
    return null;
  }
}

async function minifyCss(code) {
  try {
    const out = await transform(code, jsOptions('css'));
    return out.code;
  } catch {
    return null;
  }
}

function scriptType(openTag) {
  const match = /\stype\s*=\s*(["'])(.*?)\1/i.exec(openTag) || /\stype\s*=\s*([^\s>]+)/i.exec(openTag);
  return (match ? (match[2] ?? match[1]) : '').trim().toLowerCase();
}

function stripHtmlComments(markup) {
  // Keep IE conditional comments; drop every other <!-- ... -->.
  return markup.replace(/<!--(?!\[if|<!\[endif)[\s\S]*?-->/g, '');
}

export async function minifyHtml(html) {
  const block = /<(script|style|pre|textarea)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  let out = '';
  let last = 0;
  for (let match; (match = block.exec(html)); ) {
    out += stripHtmlComments(html.slice(last, match.index));
    const [whole, tagRaw, attrs, body] = match;
    const tag = tagRaw.toLowerCase();
    let replacement = whole;
    if (tag === 'script' && !/\ssrc\s*=/i.test(attrs) && JS_TYPES.has(scriptType(`<script${attrs}>`)) && body.trim()) {
      const min = await minifyJs(body);
      if (min !== null) replacement = `<${tagRaw}${attrs}>${min.trim()}</${tagRaw}>`;
    } else if (tag === 'style' && body.trim()) {
      const min = await minifyCss(body);
      if (min !== null) replacement = `<${tagRaw}${attrs}>${min.trim()}</${tagRaw}>`;
    }
    out += replacement;
    last = match.index + whole.length;
  }
  out += stripHtmlComments(html.slice(last));
  return out;
}

async function collect(directory, isRoot) {
  const files = [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  if (!isRoot && entries.some((entry) => entry.isFile() && entry.name === 'index.html')) return files; // a mini-app bundle
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      files.push(...(await collect(absolute, false)));
    } else if (entry.isFile()) {
      files.push(absolute);
    }
  }
  return files;
}

export async function minifyStagedWeb(destination) {
  const files = await collect(destination, true);
  let before = 0;
  let after = 0;
  let changed = 0;
  for (const file of files) {
    const name = path.basename(file).toLowerCase();
    if (name.endsWith('.min.js') || name.endsWith('.min.css')) continue;
    const ext = path.extname(name);
    if (!['.js', '.mjs', '.css', '.html', '.htm'].includes(ext)) continue;
    const source = await fs.readFile(file, 'utf8');
    let result = null;
    if (ext === '.css') result = await minifyCss(source);
    else if (ext === '.html' || ext === '.htm') result = await minifyHtml(source);
    else result = await minifyJs(source);
    if (result === null || result.length >= source.length) continue;
    await fs.writeFile(file, result);
    before += Buffer.byteLength(source);
    after += Buffer.byteLength(result);
    changed += 1;
  }
  return { changed, before, after };
}
