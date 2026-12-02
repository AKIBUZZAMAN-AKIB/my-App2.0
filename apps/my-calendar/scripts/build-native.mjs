// Builds the Calendar page of my-App2.0 as separate, minified files (no single-file bundle):
//   npm run build:native  ->  ../../www/calendar.html + ../../www/calendar-app/
//
//   www/calendar.html                      small HTML shell (minified)
//   www/calendar-app/calendar-[hash].css   Tailwind CSS, only the classes in use (minified)
//   www/calendar-app/geist-*-[hash].woff2  the Geist font, as files (not base64)
//   www/calendar-app/main-[hash].js        the entry (ES module, minified)
//   www/calendar-app/chunk-[hash].js       shared code and lazy chunks: one per calendar view,
//                                          the native storage, the subjects dialog ...
//
// Code splitting (esbuild, ES modules): a dynamic import() becomes its own file and is loaded
// only when it is first needed. The entry's static chunks get <link rel="modulepreload">.
// The output folder is emptied first, so old hashed files never pile up.
// Set CALENDAR_OUT to build somewhere else (default: the my-App2.0 www folder).

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { minify } from "html-minifier-terser";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const r = (...p) => path.join(root, ...p);
const bridgeDir = path.resolve(root, "../../bridge");
const wwwDir = path.resolve(process.env.CALENDAR_OUT || path.join(root, "../../www"));
const ASSET_DIR = "calendar-app";
const assetDir = path.join(wwwDir, ASSET_DIR);
const htmlFile = path.join(wwwDir, "calendar.html");
const tmp = r(".native-build");

fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
fs.rmSync(assetDir, { recursive: true, force: true });
fs.mkdirSync(assetDir, { recursive: true });

const hash = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8).toUpperCase();

// ---------- 1. fonts (separate woff2 files) ----------
function fontFile(name, file) {
	const buf = fs.readFileSync(r("node_modules", file));
	const out = `${name}-${hash(buf)}.woff2`;
	fs.writeFileSync(path.join(assetDir, out), buf);
	return out;
}
const LATIN =
	"U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const LATIN_EXT =
	"U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF";
const face = (file, range) =>
	`@font-face{font-family:'Geist';font-style:normal;font-display:swap;font-weight:100 900;src:url(${file}) format('woff2');unicode-range:${range}}`;
const fontsCss = [
	face(fontFile("geist-latin", "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2"), LATIN),
	face(fontFile("geist-latin-ext", "@fontsource-variable/geist/files/geist-latin-ext-wght-normal.woff2"), LATIN_EXT),
	":root{--font-geist-sans:'Geist',ui-sans-serif,system-ui,sans-serif;--font-geist-mono:ui-monospace,SFMono-Regular,Menlo,monospace}",
].join("");

// ---------- 2. Tailwind CSS (its own file) ----------
const globals = fs.readFileSync(r("src/app/globals.css"), "utf8");
if (!globals.includes('@import "tailwindcss";')) throw new Error('globals.css: @import "tailwindcss"; not found');
fs.writeFileSync(
	path.join(tmp, "entry.css"),
	globals.replace(
		'@import "tailwindcss";',
		[
			'@import "tailwindcss" source(none);',
			'@source "../src/features";',
			'@source "../src/components";',
			'@source "../src/lib";',
			'@source "../native";',
		].join("\n"),
	),
);
execFileSync(r("node_modules", ".bin", "tailwindcss"), ["-i", path.join(tmp, "entry.css"), "-o", path.join(tmp, "out.css"), "--minify"], {
	cwd: root,
	stdio: ["ignore", "ignore", "inherit"],
});
const css = (fontsCss + fs.readFileSync(path.join(tmp, "out.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const cssName = `calendar-${hash(css)}.css`;
fs.writeFileSync(path.join(assetDir, cssName), css);

// ---------- 3. JS: ES modules, split into chunks, minified ----------
// zod's `z` re-exports all ~50 message languages; the app only needs English.
const zodEnglishOnly = {
	name: "zod-english-only",
	setup(build) {
		build.onResolve({ filter: /locales\/index\.js$/ }, (args) => {
			if (!/[\\/]zod[\\/]/.test(args.importer)) return undefined;
			return { path: path.join(path.dirname(args.importer), "../locales/en.js"), namespace: "zod-en" };
		});
		build.onLoad({ filter: /.*/, namespace: "zod-en" }, (args) => ({
			contents: `export { default as en } from ${JSON.stringify(args.path)};`,
			resolveDir: path.dirname(args.path),
			loader: "js",
		}));
	},
};

const result = await esbuild.build({
	entryPoints: { main: r("native/main.tsx") },
	bundle: true,
	splitting: true,
	format: "esm",
	outdir: assetDir,
	entryNames: "[name]-[hash]",
	chunkNames: "chunk-[hash]",
	assetNames: "[name]-[hash]",
	minify: true,
	minifyIdentifiers: !process.env.KEEP_NAMES,
	platform: "browser",
	target: ["es2020", "safari15"],
	jsx: "automatic",
	alias: { "@": r("src"), "@bridge": bridgeDir },
	define: { "process.env.NODE_ENV": '"production"' },
	legalComments: "none",
	charset: "utf8",
	loader: { ".png": "file", ".svg": "file", ".woff2": "file" },
	metafile: true,
	logLevel: "warning",
	plugins: [zodEnglishOnly],
});

if (process.env.CALENDAR_METAFILE) fs.writeFileSync(process.env.CALENDAR_METAFILE, JSON.stringify(result.metafile));
const outputs = result.metafile.outputs;
const rel = (abs) => path.relative(wwwDir, path.resolve(abs)).split(path.sep).join("/");
// The page entry is native/main.tsx. Lazily imported modules (views, dialogs, the storage chunk)
// have an entryPoint too, so match the entry by name, not by "the first output with one".
const entryOut =
	Object.keys(outputs).find((file) => file.endsWith(".js") && /(^|[\\/])native[\\/]main\.tsx$/.test(outputs[file].entryPoint || "")) ||
	Object.keys(outputs).find((file) => file.endsWith(".js") && /[\\/]main-[A-Z0-9]+\.js$/.test(file));
if (!entryOut) throw new Error("esbuild produced no entry file");
// chunks the entry needs at once (static imports), preloaded in parallel with the entry
const staticChunks = outputs[entryOut].imports.filter((i) => i.kind === "import-statement").map((i) => i.path);
// The native storage chunk is always needed right after start (the saved events are read from
// it), so it is preloaded too, with the chunks it imports: it then downloads and compiles in
// parallel with the entry instead of after React's first render (one less network waterfall step).
const earlyEntries = Object.keys(outputs).filter((file) => /storage[\\/]native-store\.ts$/.test(outputs[file].entryPoint || ""));
for (const file of earlyEntries) {
	for (const dep of [file, ...outputs[file].imports.filter((i) => i.kind === "import-statement").map((i) => i.path)]) {
		if (dep !== entryOut && !staticChunks.includes(dep)) staticChunks.push(dep);
	}
}

// ---------- 4. the HTML shell (minified) ----------
const themeScript =
	"try{var t=localStorage.getItem('theme')||'system';if(t==='system')t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';document.documentElement.classList.add(t);document.documentElement.style.colorScheme=t}catch(e){}";
// First paint of the month view from the same first-paint cache React reads: the real month grid
// (day numbers, today, a dot for each cached event) instead of grey placeholder boxes, so the page
// looks like the calendar from the first frame. React replaces #root once it renders. For any
// other saved view the neutral placeholder stays.
const bootMonthScript = `try{(function(){var g=document.querySelector('#boot .g');if(!g)return;var c=null;try{c=JSON.parse(localStorage.getItem('myapp.calendar.bootCache.v1')||'null')}catch(e){}
var v=c&&c.settings&&c.settings.view;if(v&&v!=='month')return;
var ev=c&&Array.isArray(c.events)?c.events:[],col={blue:'#3b82f6',green:'#22c55e',red:'#ef4444',yellow:'#eab308',purple:'#a855f7',orange:'#f97316'};
var n=new Date(),y=n.getFullYear(),m=n.getMonth(),first=new Date(y,m,1),lead=first.getDay(),dim=new Date(y,m+1,0).getDate(),rows=Math.ceil((lead+dim)/7),h='';
var w=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(function(d){return'<div>'+d+'</div>'}).join('');
for(var i=0;i<rows*7;i++){var d=new Date(y,m,1-lead+i),inm=d.getMonth()===m,s=new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime(),e=s+864e5,dots='';
for(var k=0;k<ev.length&&dots.length<400;k++){var a=Date.parse(ev[k].startDate),b=Date.parse(ev[k].endDate);if(a<e&&b>=s)dots+='<i style="background:'+(col[ev[k].color]||col.blue)+'"></i>'}
h+='<div class="c'+(inm?'':' o')+(d.toDateString()===n.toDateString()?' n':'')+'"><span class="t">'+d.getDate()+'</span><div>'+dots+'</div></div>'}
g.outerHTML='<div class="m"><div class="w">'+w+'</div><div class="d" style="grid-template-rows:repeat('+rows+',1fr)">'+h+'</div></div>'})()}catch(e){}`;
const preload = staticChunks.map((file) => `<link rel="modulepreload" href="${rel(file)}">`).join("");
const template = fs.readFileSync(r("native/template.html"), "utf8")
	.split("__THEME_SCRIPT__").join(themeScript)
	.split("__PRELOAD__").join(preload)
	.split("__CSS_HREF__").join(`${ASSET_DIR}/${cssName}`)
	.split("__JS_SRC__").join(rel(entryOut))
	.split("__BOOT_MONTH_SCRIPT__").join(bootMonthScript)
	.split("__BOOT_CELLS__").join('<div class="b"></div>'.repeat(42));
const html = await minify(template, {
	collapseWhitespace: true,
	removeComments: true,
	removeRedundantAttributes: true,
	useShortDoctype: true,
	minifyJS: true,
	minifyCSS: true,
});
fs.writeFileSync(htmlFile, html);
fs.rmSync(tmp, { recursive: true, force: true });

// ---------- report ----------
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const files = fs.readdirSync(assetDir).sort();
let total = 0;
for (const file of files) {
	const buf = fs.readFileSync(path.join(assetDir, file));
	total += buf.length;
	const tag = path.join(assetDir, file) === path.resolve(entryOut) ? "  (entry)" : staticChunks.some((c) => path.resolve(c) === path.join(assetDir, file)) ? "  (preloaded)" : "";
	console.log(`${ASSET_DIR}/${file}  ${kb(buf.length)}  gzip ${kb(gzipSync(buf).length)}${tag}`);
}
console.log(`calendar.html  ${kb(Buffer.byteLength(html))}`);
console.log(`${files.length} files, ${kb(total)} in ${path.relative(process.cwd(), assetDir) || assetDir}`);
