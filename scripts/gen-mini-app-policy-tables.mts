// Renders the native mini-app policy tables from bridge/mini-app-native-policy.ts.
// Run: node --experimental-strip-types scripts/gen-mini-app-policy-tables.mts
import { writeFileSync } from 'node:fs';
import { renderJavaMiniAppPolicyTables, renderSwiftMiniAppPolicyTables } from '../bridge/mini-app-native-policy.ts';

writeFileSync('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/MiniAppMethodCapabilities.java', renderJavaMiniAppPolicyTables());
writeFileSync('plugins/isolated-browser/ios/Sources/NativeKitIsolatedBrowserPlugin/MiniAppMethodCapabilities.swift', renderSwiftMiniAppPolicyTables());
console.log('mini-app policy tables written');
