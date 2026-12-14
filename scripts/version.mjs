#!/usr/bin/env node
// Single source of truth for the app version: app.config.json
// (app.versionName / app.versionCode / app.buildNumber).
//
//   node scripts/version.mjs check          verify every copy agrees (CI gate)
//   node scripts/version.mjs print          print the current version as JSON
//   node scripts/version.mjs bump patch     1.0.0 -> 1.0.1, build counter +1
//   node scripts/version.mjs bump minor     1.0.0 -> 1.1.0, build counter +1
//   node scripts/version.mjs bump major     1.0.0 -> 2.0.0, build counter +1
//   node scripts/version.mjs bump build     same versionName, build counter +1
//                                           (re-release / TestFlight re-upload)
//
// Rules (see docs/RELEASING.md):
//   * versionName is semver and is what users see (Android versionName,
//     iOS MARKETING_VERSION, root package.json version).
//   * versionCode (Android) and buildNumber (iOS CURRENT_PROJECT_VERSION)
//     are ONE shared build counter: always equal, only ever increased by
//     this script, never reused. A build number means the same build on
//     both stores.
//   * CI stamps Android versionCode as counter*100000 + run_number so every
//     published CI build installs over the previous one; the counter in
//     app.config.json stays the human-managed release number.
//   * Never edit the copies by hand: bump here, then commit everything this
//     script touched. `check` fails CI if any copy drifted.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const write = (p, s) => fs.writeFileSync(path.join(root, p), s);

const FILES = {
  config: 'app.config.json',
  pkg: 'package.json',
  gradle: 'android/app/build.gradle',
  pbxproj: 'ios/App/App.xcodeproj/project.pbxproj',
};

function current() {
  const config = JSON.parse(read(FILES.config));
  const { versionName, versionCode, buildNumber } = config.app ?? {};
  return { versionName, versionCode, buildNumber: Number(buildNumber) };
}

function problems({ versionName, versionCode, buildNumber }) {
  const out = [];
  if (!/^\d+\.\d+\.\d+$/.test(versionName ?? '')) {
    out.push(`app.config.json app.versionName "${versionName}" is not semver (x.y.z)`);
  }
  if (!Number.isInteger(versionCode) || versionCode < 1) {
    out.push(`app.config.json app.versionCode "${versionCode}" is not a positive integer`);
  }
  if (!Number.isInteger(buildNumber) || buildNumber < 1) {
    out.push(`app.config.json app.buildNumber "${buildNumber}" is not a positive integer`);
  }
  if (buildNumber !== versionCode) {
    out.push(
      `build counter split: versionCode=${versionCode} but buildNumber=${buildNumber} ` +
        '(they are one shared counter; run `node scripts/version.mjs bump build` after fixing)',
    );
  }
  const pkg = JSON.parse(read(FILES.pkg));
  if (pkg.version !== versionName) {
    out.push(`package.json version "${pkg.version}" != versionName "${versionName}"`);
  }
  const gradle = read(FILES.gradle);
  const gName = gradle.match(/versionName\s+"([^"]+)"/)?.[1];
  const gCode = gradle.match(/versionCode\s+(\d+)/)?.[1];
  if (gName !== versionName) out.push(`android/app/build.gradle versionName "${gName}" != "${versionName}"`);
  if (Number(gCode) !== versionCode) out.push(`android/app/build.gradle versionCode "${gCode}" != ${versionCode}`);
  const pbxproj = read(FILES.pbxproj);
  for (const m of pbxproj.matchAll(/MARKETING_VERSION = ([^;]+);/g)) {
    if (m[1].trim() !== versionName) out.push(`project.pbxproj MARKETING_VERSION "${m[1].trim()}" != "${versionName}"`);
  }
  for (const m of pbxproj.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)) {
    if (Number(m[1].trim()) !== buildNumber) {
      out.push(`project.pbxproj CURRENT_PROJECT_VERSION "${m[1].trim()}" != ${buildNumber}`);
    }
  }
  return out;
}

function apply({ versionName, versionCode }) {
  const buildNumber = versionCode;
  // Regex edits, not JSON re-serialisation: these files are hand-formatted
  // and a full rewrite would bury the version change in formatting churn.
  write(FILES.config, read(FILES.config)
    .replace(/("versionName":\s*")[^"]+(")/, `$1${versionName}$2`)
    .replace(/("versionCode":\s*)\d+/, `$1${versionCode}`)
    .replace(/("buildNumber":\s*")[^"]+(")/, `$1${buildNumber}$2`));
  write(FILES.pkg, read(FILES.pkg).replace(/("version":\s*")[^"]+(")/, `$1${versionName}$2`));
  write(FILES.gradle, read(FILES.gradle)
    .replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
    .replace(/versionName\s+"[^"]+"/, `versionName "${versionName}"`));
  write(FILES.pbxproj, read(FILES.pbxproj)
    .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${versionName};`)
    .replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${buildNumber};`));
}

const [command, arg] = process.argv.slice(2);
const now = current();

if (command === 'print') {
  console.log(JSON.stringify(now));
} else if (command === 'check' || command === undefined) {
  const bad = problems(now);
  if (bad.length) {
    console.error('version check FAILED — app.config.json is the source of truth:');
    for (const p of bad) console.error(`  - ${p}`);
    console.error('Fix with: node scripts/version.mjs bump <patch|minor|major|build>');
    process.exit(1);
  }
  console.log(`version ${now.versionName} (build ${now.versionCode}) — all fields agree`);
} else if (command === 'bump') {
  const bad = problems(now);
  if (bad.length) {
    console.error('refusing to bump while version fields disagree:');
    for (const p of bad) console.error(`  - ${p}`);
    process.exit(1);
  }
  let [major, minor, patch] = now.versionName.split('.').map(Number);
  if (arg === 'major') { major += 1; minor = 0; patch = 0; }
  else if (arg === 'minor') { minor += 1; patch = 0; }
  else if (arg === 'patch') { patch += 1; }
  else if (arg !== 'build') {
    console.error('usage: node scripts/version.mjs bump <patch|minor|major|build>');
    process.exit(2);
  }
  const next = { versionName: `${major}.${minor}.${patch}`, versionCode: now.versionCode + 1 };
  apply(next);
  const after = problems(current());
  if (after.length) {
    console.error('bump wrote inconsistent fields (this is a bug in version.mjs):');
    for (const p of after) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`version ${now.versionName} (build ${now.versionCode}) -> ${next.versionName} (build ${next.versionCode})`);
  console.log('Updated: app.config.json, package.json, android/app/build.gradle, ios/App/App.xcodeproj/project.pbxproj');
  console.log('Next: move CHANGELOG.md [Unreleased] into a dated section, commit, tag v' + next.versionName);
} else {
  console.error('usage: node scripts/version.mjs <check|print|bump patch|minor|major|build>');
  process.exit(2);
}
