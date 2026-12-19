import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(await fs.readFile(path.join(root, 'app.config.json'), 'utf8'));
const wc = config.widget ?? { enabled: false, homeScreen: { enabled: false, resizeEnabled: true, updatePeriodMinutes: 30, kinds: [] }, floating: { enabled: false, title: '', page: '', width: 240, height: 220, startOnLaunch: false } };

// Must match NativeAgentBackgroundTask.taskIdentifier in the native-agent plugin
// (plugins/native-agent/ios/Sources/NativeAgentPlugin/NativeAgentBackgroundTask.swift).
const AGENT_WAKE_TASK_ID = 'io.t6x.nativeagent.wake';
// The identifier is only whitelisted (and the launch handler only registered)
// when the registrar really ships with the plugin: whitelisting an id nobody
// registers would promise iOS background agent runs that can never happen, and
// registering an id that is not whitelisted kills the process. The check keeps
// the two halves locked together.
const agentWakeTaskFile = path.join(
  root,
  'plugins/native-agent/ios/Sources/NativeAgentPlugin/NativeAgentBackgroundTask.swift',
);
const agentWakeSupported = config.features.agent === true && existsSync(agentWakeTaskFile);

const xml = (value) => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&apos;');

const exists = async (target) => fs.access(target).then(() => true).catch(() => false);

async function findFiles(dir, fileName) {
  if (!(await exists(dir))) return [];
  const found = [];
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, item.name);
    if (item.isDirectory()) found.push(...await findFiles(target, fileName));
    else if (item.name === fileName) found.push(target);
  }
  return found;
}

function androidPermissions() {
  const f = config.features;
  const a = config.android;
  const permissions = new Set([
    'android.permission.INTERNET',
    'android.permission.ACCESS_NETWORK_STATE',
    // Voice input (composer dictation, the device speech tool, mini-app SpeechRecognition):
    // MainActivity asks for RECORD_AUDIO at runtime, so it must be declared.
    'android.permission.RECORD_AUDIO',
    'android.permission.MODIFY_AUDIO_SETTINGS'
  ]);

  if (f.camera) permissions.add('android.permission.CAMERA');
  if (f.location || f.backgroundLocation) {
    permissions.add('android.permission.ACCESS_COARSE_LOCATION');
    permissions.add('android.permission.ACCESS_FINE_LOCATION');
  }
  if (f.localNotifications || f.pushNotificationsReady || f.advancedAlarms || f.backgroundLocation) {
    permissions.add('android.permission.POST_NOTIFICATIONS');
  }
  if (f.advancedAlarms) {
    permissions.add('android.permission.VIBRATE');
    permissions.add('android.permission.WAKE_LOCK');
    permissions.add('android.permission.RECEIVE_BOOT_COMPLETED');
    permissions.add('android.permission.FOREGROUND_SERVICE');
    permissions.add('android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK');
    // Exact alarms (audit F8): this app ships 'schedule' only. SCHEDULE_EXACT_ALARM is
    // user-granted ("Alarms & reminders") and gates every exact API — setAlarmClock,
    // setExact and setExactAndAllowWhileIdle all throw SecurityException without it
    // (targetSdk 31+), and Android 14+ denies it by default for new installs targeting
    // 13+. USE_EXACT_ALARM would auto-grant but is Play-restricted to apps whose core
    // function is an alarm clock/calendar; this is a super-app, so it must not be
    // declared. Without the grant, alarms fall back to inexact and report exact=false.
    // The 'use'/'both' modes stay available in the generator for a future core-alarm
    // variant, but app.config.json must keep exactAlarmPermissionMode: "schedule".
    if (a.exactAlarmPermissionMode === 'schedule' || a.exactAlarmPermissionMode === 'both') permissions.add('android.permission.SCHEDULE_EXACT_ALARM');
    if (a.exactAlarmPermissionMode === 'use' || a.exactAlarmPermissionMode === 'both') permissions.add('android.permission.USE_EXACT_ALARM');
    // "Allow the app to run in the background" prompt (battery optimisation exemption) and
    // AlarmClock.ACTION_SET_ALARM (set an alarm in the phone's own Clock app).
    permissions.add('android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS');
    permissions.add('com.android.alarm.permission.SET_ALARM');
    if (a.fullScreenAlarm) permissions.add('android.permission.USE_FULL_SCREEN_INTENT');
  }
  if (f.widget && wc.enabled && wc.floating.enabled) {
    // FloatingWidgetService runs as a specialUse foreground service. Declared
    // here (a Set) rather than in the floating-permissions string below, so it
    // can never duplicate the advancedAlarms/backgroundLocation declaration.
    permissions.add('android.permission.FOREGROUND_SERVICE');
  }
  if (f.backgroundLocation && a.backgroundLocationForegroundService) {
    permissions.add('android.permission.ACCESS_BACKGROUND_LOCATION');
    permissions.add('android.permission.FOREGROUND_SERVICE');
    permissions.add('android.permission.FOREGROUND_SERVICE_LOCATION');
  }
  return [...permissions];
}

function allHomeWidgetKinds() {
  const kinds = [...wc.homeScreen.kinds];
  // Android ComponentNames must exist in the manifest before a Mini App is
  // installed. Reserve bounded provider slots; the broker later binds each slot
  // to an owner + artifact ID instead of allowing arbitrary runtime class names.
  if (config.features.appBrowser && config.appBrowser.enabled) {
    const count = config.appBrowser.maxActiveHomeWidgets ?? 8;
    for (let index = 1; index <= count; index += 1) {
      const suffix = String(index).padStart(2, '0');
      kinds.push({
        id: `nativekit-miniapp-slot-${suffix}`,
        label: `Mini App Widget ${suffix}`,
        layout: 'medium', minWidthDp: 140, minHeightDp: 140,
        targetCellWidth: 2, targetCellHeight: 2,
      });
    }
  }
  const ids = new Set();
  for (const kind of kinds) {
    if (ids.has(kind.id)) throw new Error(`Duplicate/reserved widget kind: ${kind.id}`);
    ids.add(kind.id);
  }
  return kinds;
}

function androidManifest() {
  let permissions = androidPermissions().map((name) => `    <uses-permission android:name="${name}" />`).join('\n');
  if (config.android.exactAlarmPermissionMode === 'schedule') {
    // Keep the exact-alarm rationale in the shipped manifest, not just in this file.
    permissions = permissions.replace(
      '    <uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" />',
      '    <uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" />\n'
        + '    <!-- Exact alarms: SCHEDULE_EXACT_ALARM is user-granted ("Alarms & reminders").\n'
        + '         setAlarmClock/setExact/setExactAndAllowWhileIdle all throw SecurityException\n'
        + '         without it (targetSdk 31+); Android 14+ denies it by default for new installs\n'
        + '         targeting 13+. No USE_EXACT_ALARM: that auto-grant is Play-restricted to apps\n'
        + '         whose core function is an alarm clock/calendar, and this is a super-app, so\n'
        + '         the user-granted permission is the policy-safe route. Without the grant,\n'
        + '         alarms fall back to inexact and are reported exact=false. -->',
    );
  }
  // @capacitor/filesystem refuses public/external storage calls unless these are DECLARED
  // (its manifest check ignores maxSdkVersion, so caps keep them Play-safe and no-op on
  // modern Android). App-scoped directories (Data/Library) need no permission at all.
  const legacyStorage = config.features.filesystem
    ? '\n    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />'
      + '\n    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />'
    : '';
  const widgetFeature = config.features.widget && wc.enabled;
  // Home-screen widgets need one <receiver> per declared kind. Each kind gets its own
  // generated provider subclass (a stable ComponentName is required by Android), plus a
  // provider-info XML we write into android/app/src/main/res/xml in configureWidgets().
  const widgetReceivers = widgetFeature && wc.homeScreen.enabled
    ? allHomeWidgetKinds().map((kind) => {
        const cls = `${config.app.id}.Widget_${sanitizeKind(kind.id)}`;
        return '\n\n        <receiver' +
               '\n            android:name="' + cls + '"' +
               '\n            android:enabled="true"' +
               '\n            android:exported="true"' +
               '\n            android:label="@string/app_name">' +
               '\n            <intent-filter>' +
               '\n                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />' +
               '\n            </intent-filter>' +
               '\n            <meta-data' +
               '\n                android:name="android.appwidget.provider"' +
               '\n                android:resource="@xml/' + sanitizeKind(kind.id) + '_widget_provider" />' +
               '\n        </receiver>';
      }).join('')
    : '';
  const floatingService = widgetFeature && wc.floating.enabled
    ? '\n\n        <service' +
      '\n            android:name="dev.nativekit.widget.FloatingWidgetService"' +
      '\n            android:exported="false"' +
      '\n            android:foregroundServiceType="specialUse"' +
      '\n            android:stopWithTask="false">' +
      '\n            <property' +
      '\n                android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"' +
      '\n                android:value="floating widget overlay" />' +
      '\n        </service>'
    : '';
  // FOREGROUND_SERVICE itself comes from androidPermissions() (deduplicated);
  // only the overlay + specialUse type permissions are floating-specific.
  const floatingPermissions = widgetFeature && wc.floating.enabled
    ? '\n    <uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW" />' +
      '\n    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE" />'
    : '';
  const cameraFeature = config.features.camera
    ? '\n    <uses-feature android:name="android.hardware.camera" android:required="false" />'
    : '';
  const locationFeature = (config.features.location || config.features.backgroundLocation)
    ? '\n    <uses-feature android:name="android.hardware.location.gps" android:required="false" />'
    : '';
  // Nearby Connections (feature: nearby) — the @capacitor-trancee/nearby-connections plugin
  // ships an EMPTY manifest, so every BT/Wi-Fi transport permission has to be declared here.
  // neverForLocation on SCAN + NEARBY_WIFI_DEVICES keeps us out of the location-prompt path
  // on Android 12+ (location itself is still declared for older devices via features.location).
  const nearbyPermissions = config.features.nearby
    ? '\n    <!-- Nearby Connections: Bluetooth + Wi-Fi transports (plugin manifest is empty; we declare everything) -->'
      + '\n    <uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30" />'
      + '\n    <uses-permission android:name="android.permission.BLUETOOTH_ADMIN" android:maxSdkVersion="30" />'
      + '\n    <uses-permission android:name="android.permission.BLUETOOTH_SCAN" android:usesPermissionFlags="neverForLocation" />'
      + '\n    <uses-permission android:name="android.permission.BLUETOOTH_ADVERTISE" />'
      + '\n    <uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />'
      + '\n    <uses-permission android:name="android.permission.NEARBY_WIFI_DEVICES" android:usesPermissionFlags="neverForLocation" />'
      + '\n    <uses-permission android:name="android.permission.ACCESS_WIFI_STATE" />'
      + '\n    <uses-permission android:name="android.permission.CHANGE_WIFI_STATE" />'
      + '\n    <uses-permission android:name="android.permission.CHANGE_NETWORK_STATE" />'
      + '\n    <uses-feature android:name="android.hardware.bluetooth" android:required="false" />'
      + '\n    <uses-feature android:name="android.hardware.bluetooth_le" android:required="false" />'
      + '\n    <uses-feature android:name="android.hardware.wifi.aware" android:required="false" />'
    : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
${permissions}${legacyStorage}${nearbyPermissions}${floatingPermissions}${cameraFeature}${locationFeature}

    <!-- Android 11+ package visibility: without this SpeechRecognizer.isRecognitionAvailable()
         returns false and voice input (composer dictation, device speech tool) cannot start. -->
    <queries>
        <intent>
            <action android:name="android.speech.RecognitionService" />
        </intent>
        <intent>
            <action android:name="android.speech.action.RECOGNIZE_SPEECH" />
        </intent>
    </queries>

    <application
        android:allowBackup="false"
        android:enableOnBackInvokedCallback="true"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:roundIcon="@mipmap/ic_launcher_round"
        android:supportsRtl="true"
        android:theme="@style/AppTheme"
        android:usesCleartextTraffic="${config.network.allowCleartext}">

        <meta-data android:name="dev.nativekit.ALARM_CHANNEL_ID" android:value="${xml(config.android.alarmChannelId)}" />
        <meta-data android:name="dev.nativekit.LOCATION_CHANNEL_ID" android:value="nativekit_location" />
        <meta-data android:name="dev.nativekit.FLOATING_START_ON_LAUNCH" android:value="${config.widget.floating.startOnLaunch}" />

        <activity
            android:name=".MainActivity"
            android:configChanges="orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode|navigation|density"
            android:exported="true"
            android:label="@string/title_activity_main"
            android:launchMode="singleTask"
            android:theme="@style/AppTheme.NoActionBarLaunch"
            android:windowSoftInputMode="adjustNothing">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>

        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>
        ${widgetReceivers}${floatingService}
    </application>
</manifest>
`;
}

function appDelegate() {
  const backgroundImport = config.features.backgroundRunner ? '\nimport CapacitorBackgroundRunner' : '';
  const backgroundLaunch = config.features.backgroundRunner ? `
        BackgroundRunnerPlugin.registerBackgroundTask()
        BackgroundRunnerPlugin.handleApplicationDidFinishLaunching(launchOptions: launchOptions)` : '';
  // BGTaskScheduler requires the launch handler to be registered before the app
  // finishes launching — the plugin cannot do it from load() (too late) and a
  // background launch has no WebView at all. Registering twice with the same
  // identifier kills the process, so the plugin guards it with a static flag.
  // The importable Swift module is the package's TARGET name, not its product
  // name: plugins/native-agent/Package.swift ships the product
  // `CapacitorNativeAgent` built from the target `NativeAgentPlugin`, so
  // `import CapacitorNativeAgent` fails to resolve (the iOS CI job caught it with
  // "unable to resolve module dependency: 'CapacitorNativeAgent'").
  const agentImport = agentWakeSupported ? '\nimport NativeAgentPlugin' : '';
  const agentLaunch = agentWakeSupported ? `
        NativeAgentBackgroundTask.registerIfNeeded()` : '';
  const remoteNotification = config.features.backgroundRunner ? `

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        BackgroundRunnerPlugin.dispatchEvent(event: "remoteNotification", eventArgs: userInfo) { result in
            switch result {
            case .success: completionHandler(.newData)
            case .failure: completionHandler(.failed)
            }
        }
    }` : '';

  return `import UIKit
import Capacitor${backgroundImport}${agentImport}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {${backgroundLaunch}${agentLaunch}
        return true
    }${remoteNotification}

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let scene = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        scene.delegateClass = SceneDelegate.self
        return scene
    }
}
`;
}

const plistValue = (value) => {
  if (typeof value === 'boolean') return value ? '<true/>' : '<false/>';
  if (Array.isArray(value)) return `<array>\n${value.map((item) => `\t\t<string>${xml(item)}</string>`).join('\n')}\n\t</array>`;
  return `<string>${xml(value)}</string>`;
};

function infoPlist() {
  const entries = new Map([
    ['CAPACITOR_DEBUG', '$(CAPACITOR_DEBUG)'],
    ['CFBundleDevelopmentRegion', '$(DEVELOPMENT_LANGUAGE)'],
    ['CFBundleDisplayName', config.app.name],
    ['CFBundleExecutable', '$(EXECUTABLE_NAME)'],
    ['CFBundleIdentifier', '$(PRODUCT_BUNDLE_IDENTIFIER)'],
    ['CFBundleInfoDictionaryVersion', '6.0'],
    ['CFBundleName', '$(PRODUCT_NAME)'],
    ['CFBundlePackageType', 'APPL'],
    ['CFBundleShortVersionString', '$(MARKETING_VERSION)'],
    ['CFBundleVersion', '$(CURRENT_PROJECT_VERSION)'],
    ['LSRequiresIPhoneOS', true],
    ['UILaunchStoryboardName', 'LaunchScreen'],
    ['UIMainStoryboardFile', 'Main'],
    ['UISupportedInterfaceOrientations', [
      'UIInterfaceOrientationPortrait',
      'UIInterfaceOrientationLandscapeLeft',
      'UIInterfaceOrientationLandscapeRight'
    ]],
    ['UISupportedInterfaceOrientations~ipad', [
      'UIInterfaceOrientationPortrait',
      'UIInterfaceOrientationPortraitUpsideDown',
      'UIInterfaceOrientationLandscapeLeft',
      'UIInterfaceOrientationLandscapeRight'
    ]],
    ['UIViewControllerBasedStatusBarAppearance', true]
  ]);

  if (config.features.camera) {
    entries.set('NSCameraUsageDescription', config.permissions.camera);
    entries.set('NSPhotoLibraryUsageDescription', config.permissions.photos);
    entries.set('NSPhotoLibraryAddUsageDescription', config.permissions.photos);
  }
  if (config.features.location || config.features.backgroundLocation) {
    entries.set('NSLocationWhenInUseUsageDescription', config.permissions.locationWhenInUse);
  }
  if (config.features.backgroundLocation) {
    entries.set('NSLocationAlwaysAndWhenInUseUsageDescription', config.permissions.locationAlways);
    entries.set('NSLocationAlwaysUsageDescription', config.permissions.locationAlways);
  }
  if (config.features.advancedAlarms && config.ios.alarmKitOnIOS26) {
    entries.set('NSAlarmKitUsageDescription', config.permissions.alarmKit);
  }
  // BGTaskScheduler refuses to register an identifier that is not whitelisted here,
  // so every background task owner must contribute its id to the SAME array.
  const bgTaskIds = [];
  if (config.features.backgroundRunner) bgTaskIds.push(config.backgroundRunner.taskIdentifier);
  // On-device agent: cron jobs / heartbeat wakes are driven by a BGProcessingTask.
  // Without this identifier scheduleBackgroundWakes() resolves jobScheduled:false
  // and every scheduled agent job silently never runs on iOS.
  if (config.features.agent && agentWakeSupported) bgTaskIds.push(AGENT_WAKE_TASK_ID);
  if (bgTaskIds.length) {
    entries.set('BGTaskSchedulerPermittedIdentifiers', [...new Set(bgTaskIds)]);
  }
  // Nearby Connections (feature: nearby) — the plugin's iOS implementation (Google's
  // Swift port) needs Bluetooth + Local Network usage strings or CoreBluetooth/NW
  // refuse to start (README declares both as required).
  if (config.features.nearby) {
    entries.set('NSBluetoothAlwaysUsageDescription', 'কাছের ডিভাইসের সাথে অফলাইন সংযোগ ও ফাইল/চ্যাট আদান-প্রদান করতে Bluetooth প্রয়োজন।');
    entries.set('NSLocalNetworkUsageDescription', 'একই লোকাল নেটওয়ার্কের ডিভাইসের সাথে ছবি/ফাইল/চ্যাট পাঠাতে লোকাল নেটওয়ার্ক অ্যাক্সেস প্রয়োজন।');
  }

  const modes = [];
  if (config.ios.backgroundFetch) modes.push('fetch');
  // The agent's wake task is a BGProcessingTask, which requires the 'processing'
  // background mode even if the host app did not opt into backgroundProcessing.
  if (config.ios.backgroundProcessing || agentWakeSupported) modes.push('processing');
  if (config.features.backgroundLocation && config.ios.backgroundLocation) modes.push('location');
  if (config.ios.pushCapabilityConfigured) modes.push('remote-notification');
  if (modes.length) entries.set('UIBackgroundModes', modes);

  const simpleEntries = [...entries].map(([key, value]) => `\t<key>${key}</key>\n\t${plistValue(value)}`).join('\n');
  const ats = config.network.allowCleartext ? `
\t<key>NSAppTransportSecurity</key>
\t<dict><key>NSAllowsArbitraryLoads</key><true/></dict>` : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${simpleEntries}${ats}
\t<key>CFBundleURLTypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>CFBundleURLName</key><string>${xml(config.app.id)}</string>
\t\t\t<key>CFBundleURLSchemes</key><array><string>${xml(config.app.urlScheme)}</string></array>
\t\t</dict>
\t</array>
\t<key>UIApplicationSceneManifest</key>
\t<dict>
\t\t<key>UIApplicationSupportsMultipleScenes</key><false/>
\t\t<key>UISceneConfigurations</key>
\t\t<dict>
\t\t\t<key>UIWindowSceneSessionRoleApplication</key>
\t\t\t<array>
\t\t\t\t<dict>
\t\t\t\t\t<key>UISceneConfigurationName</key><string>Default Configuration</string>
\t\t\t\t\t<key>UISceneDelegateClassName</key><string>$(PRODUCT_MODULE_NAME).SceneDelegate</string>
\t\t\t\t\t<key>UISceneStoryboardFile</key><string>Main</string>
\t\t\t\t</dict>
\t\t\t</array>
\t\t</dict>
\t</dict>
</dict>
</plist>
`;
}

function sanitizeKind(kind) {
  const cleaned = String(kind).replace(/[^A-Za-z0-9_]/g, '_') || 'W';
  return /^[0-9]/.test(cleaned) ? 'N' + cleaned : cleaned;
}

async function configureWidgets() {
  const widgetFeature = config.features.widget && wc.enabled;
  if (!widgetFeature || !wc.homeScreen.enabled) return;
  const androidDir = path.join(root, 'android');
  const resXmlDir = path.join(androidDir, 'app/src/main/res/xml');
  await fs.mkdir(resXmlDir, { recursive: true });
  const javaRoot = path.join(androidDir, 'app/src/main/java', ...config.app.id.split('.'));
  const resize = wc.homeScreen.resizeEnabled ? 'horizontal|vertical' : 'none';
  const period = wc.homeScreen.updatePeriodMinutes * 60_000;
  for (const kind of allHomeWidgetKinds()) {
    const name = sanitizeKind(kind.id);
    const info = [
      '<appwidget-provider xmlns:android="http://schemas.android.com/apk/res/android"',
      `    android:minWidth="${kind.minWidthDp}dp"`,
      `    android:minHeight="${kind.minHeightDp}dp"`,
      `    android:minResizeWidth="${kind.minWidthDp}dp"`,
      `    android:minResizeHeight="${kind.minHeightDp}dp"`,
      `    android:targetCellWidth="${kind.targetCellWidth}"`,
      `    android:targetCellHeight="${kind.targetCellHeight}"`,
      `    android:updatePeriodMillis="${period}"`,
      `    android:initialLayout="@layout/widget_${kind.layout}"`,
      `    android:previewLayout="@layout/widget_${kind.layout}"`,
      `    android:resizeMode="${resize}"`,
      '    android:widgetCategory="home_screen"',
      '    android:description="@string/nativekit_widget_description"',
      '/>',
    ].join('\n');
    await fs.writeFile(path.join(resXmlDir, `${name}_widget_provider.xml`), `${info}\n`);

    const classFile = path.join(javaRoot, `Widget_${name}.java`);
    await fs.mkdir(path.dirname(classFile), { recursive: true });
    const escaped = String(kind.id).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const stub = `package ${config.app.id};\n\n`
      + `import dev.nativekit.widget.NativeKitWidgetProvider;\n\n`
      + `/** Generated by NativeKit for home-screen widget kind '${kind.id}'. */\n`
      + `public final class Widget_${name} extends NativeKitWidgetProvider {\n`
      + `    @Override public String kind() { return "${escaped}"; }\n`
      + `}\n`;
    await fs.writeFile(classFile, stub);
  }
}

async function configureAndroid() {
  const androidDir = path.join(root, 'android');
  if (!(await exists(androidDir))) throw new Error('android/ নেই—আগে npm run native:init চালান।');

  await fs.writeFile(path.join(androidDir, 'app/src/main/AndroidManifest.xml'), androidManifest());

  const valuesPath = path.join(androidDir, 'app/src/main/res/values/strings.xml');
  let values = await fs.readFile(valuesPath, 'utf8');
  values = values
    .replace(/<string name="app_name">[\s\S]*?<\/string>/, `<string name="app_name">${xml(config.app.name)}</string>`)
    .replace(/<string name="title_activity_main">[\s\S]*?<\/string>/, `<string name="title_activity_main">${xml(config.app.name)}</string>`);
  await fs.writeFile(valuesPath, values);

  const varsPath = path.join(androidDir, 'variables.gradle');
  let vars = await fs.readFile(varsPath, 'utf8');
  vars = vars
    .replace(/minSdkVersion\s*=\s*\d+/, `minSdkVersion = ${config.android.minSdk}`)
    .replace(/compileSdkVersion\s*=\s*\d+/, `compileSdkVersion = ${config.android.compileSdk}`)
    .replace(/targetSdkVersion\s*=\s*\d+/, `targetSdkVersion = ${config.android.targetSdk}`);
  await fs.writeFile(varsPath, vars);

  const buildPath = path.join(androidDir, 'app/build.gradle');
  let build = await fs.readFile(buildPath, 'utf8');
  build = build
    .replace(/namespace\s*=\s*"[^"]+"/, `namespace = "${config.app.id}"`)
    .replace(/applicationId\s+"[^"]+"/, `applicationId "${config.app.id}"`)
    .replace(/versionCode\s+\d+/, `versionCode ${config.app.versionCode}`)
    .replace(/versionName\s+"[^"]+"/, `versionName "${config.app.versionName}"`);

  const signingPreamble = `def nativeKitKeystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
def nativeKitSigningReady = nativeKitKeystorePath && System.getenv("ANDROID_KEYSTORE_PASSWORD") && System.getenv("ANDROID_KEY_ALIAS") && System.getenv("ANDROID_KEY_PASSWORD")`;
  // Rebuild the generated prefix by slicing at the *first physical* android
  // block. A broad multiline regex can accidentally retain/interleave a
  // Capacitor-added flatDir line in the middle of `nativeKitKeystorePath`, which
  // makes Gradle fail with a nonsensical syntax error on a later sync.
  const applicationPlugin = "apply plugin: 'com.android.application'";
  const androidBlockStart = build.indexOf('\nandroid {');
  if (!build.startsWith(applicationPlugin) || androidBlockStart < 0) {
    throw new Error('android/app/build.gradle-এর application plugin বা android block পাওয়া যায়নি।');
  }
  build = `${applicationPlugin}\n\n${signingPreamble}${build.slice(androidBlockStart)}`;

  // Do this after replacing the generated signing preamble. Otherwise a
  // previously interrupted file can have the flatDir text captured by the
  // broad preamble-repair range and break Gradle syntax on the next sync.
  // The @capacitor/background-runner postinstall (scripts/install_libs.js) looks
  // for the Capacitor flatDir line *exactly* and expects the background-runner
  // path on its own line directly below it (`\n\t\tdirs '<bg>', 'libs'`). If the
  // two shapes disagree, that postinstall cannot find its anchor, inserts at a
  // random offset (indexOf === -1) and corrupts build.gradle on every `npm ci`.
  // So we always write the exact shape install_libs.js checks for, which makes
  // it a no-op on every later install.
  const bgRunnerLibs = '../../node_modules/@capacitor/background-runner/android/src/main/libs';
  const capacitorFlatDir = "dirs '../capacitor-cordova-android-plugins/src/main/libs', 'libs'";
  const legacyInlineFlatDir = `dirs '../capacitor-cordova-android-plugins/src/main/libs', '${bgRunnerLibs}', 'libs'`;
  const bgRunnerFlatDir = `dirs '${bgRunnerLibs}', 'libs'`;
  if (build.includes(legacyInlineFlatDir)) {
    build = build.replace(legacyInlineFlatDir, `${capacitorFlatDir}\n\t\t${bgRunnerFlatDir}`);
  } else if (!build.includes(`\n\t\t${bgRunnerFlatDir}`)) {
    build = build.replace(capacitorFlatDir, `${capacitorFlatDir}\n\t\t${bgRunnerFlatDir}`);
  }

  if (!build.includes('NATIVEKIT_SIGNING_START')) {
    build = build.replace("android {", `android {
    // NATIVEKIT_SIGNING_START
    signingConfigs {
        release {
            if (nativeKitSigningReady) {
                storeFile file(nativeKitKeystorePath)
                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }
    // NATIVEKIT_SIGNING_END`);
    build = build.replace('release {\n            minifyEnabled', 'release {\n            if (nativeKitSigningReady) signingConfig signingConfigs.release\n            minifyEnabled');
  }
  await fs.writeFile(buildPath, build);

  const javaRoot = path.join(androidDir, 'app/src/main/java');
  const mainFiles = await findFiles(javaRoot, 'MainActivity.java');
  const target = path.join(javaRoot, ...config.app.id.split('.'), 'MainActivity.java');
  await fs.mkdir(path.dirname(target), { recursive: true });
  // The committed MainActivity is the one that ships (it carries nkRoute reminder routing, the
  // display cutout and text zoom handling and more than the template): CI must build that file,
  // so it is only generated when the app id has none yet. A MainActivity under another package
  // (app id changed) is moved to the new package instead of being regenerated from the template.
  const existing = await fs.readFile(target, 'utf8').catch(() => null);
  if (existing === null) {
    const previous = mainFiles.find((file) => path.resolve(file) !== path.resolve(target));
    const moved = previous ? await fs.readFile(previous, 'utf8').catch(() => null) : null;
    await fs.writeFile(target, moved ? moved.replace(/^package\s+[\w.]+;/m, `package ${config.app.id};`) : mainActivity(config.app.id));
  }
  for (const file of mainFiles) if (path.resolve(file) !== path.resolve(target)) await fs.rm(file);

  // Widget providers (receiver + provider-info XML + generated subclass) + floating service.
  await configureWidgets();
}

function mainActivity(appId) {
  return `package ${appId};

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import java.util.Locale;

public class MainActivity extends BridgeActivity {

    private int lastInsetTop = 0;
    private int lastInsetRight = 0;
    private int lastInsetBottom = 0;
    private int lastInsetLeft = 0;
    // IME (on-screen keyboard) bottom inset in px, measured from the window's
    // bottom edge, as WindowInsets report it. 0 while the keyboard is closed.
    private int lastImeBottom = 0;
    // The same value read from the visible display frame, only for devices whose
    // WindowInsets never report the IME.
    private int fallbackImeBottom = 0;
    // True once WindowInsets reported a visible IME. From then on they are the
    // only source and the visible-frame fallback stays out of it (it used to
    // overrule them and put the WebView back under the keyboard).
    private boolean imeInsetsSeen = false;
    private int lastKeyboardHeight = 0;

    // STATUS BAR, for every page with no per-page code: the WebView starts BELOW
    // the status bar (a top margin of the real inset) and the strip above it is
    // painted in the colour at the top of the page, so no header can ever slide
    // under the clock. Pages then see a top inset of 0, so headers that already
    // add var(--safe-area-inset-top) or env() get no double gap.
    // A page that wants to draw under the status bar itself (Home, with its
    // animated backgrounds) opts in with <meta name="nk-edge-to-edge" content="on">
    // and gets the real inset published instead, exactly as before.
    private boolean edgeToEdgePage = false;
    private int topStripColor = 0xFF060B16;
    private int appliedTopMargin = -1;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        installCrashLogger();
        super.onCreate(savedInstanceState);

        // BLEND MODE (owner-tested): transparent system bars must carry the PAGE
        // colors, so the window is full edge-to-edge here. Without this the decor's
        // dark windowBackground showed through the transparent bars — users saw a
        // permanent dark strip instead of the page.
        applyBlendWindow();
        // KEYBOARD = COVER, NEVER RESIZE. The window is never resized or panned
        // for the keyboard (API 30+): the WebView keeps one fixed size, the
        // keyboard simply covers the bottom of it, exactly like a phone browser
        // with interactive-widget=resizes-visual. The IME inset is still
        // delivered to the insets listener below, so the page can scroll the
        // focused field above the keyboard. Before API 30 the IME inset is only
        // delivered with adjustResize, so those devices keep it.
        getWindow().setSoftInputMode(android.os.Build.VERSION.SDK_INT >= 30
                ? android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
                : android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        installFullscreenImmersiveWatcher();
        installImmersiveJsBridge();
        installImeFallback();

        // Deterministic safe-area bridge: read the insets and publish them as
        // --safe-area-inset-* CSS variables. The keyboard has exactly ONE owner:
        // applyImeInset() below (SystemBars insetsHandling=disable, and the IME
        // inset is removed before it reaches the views under the decor), so the
        // keyboard can never shrink the viewport twice.
        View decor = getWindow().getDecorView();
        ViewCompat.setOnApplyWindowInsetsListener(decor, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            lastInsetTop = bars.top;
            lastInsetRight = bars.right;
            lastInsetBottom = bars.bottom;
            lastInsetLeft = bars.left;
            // KEYBOARD: only measured here and published as --keyboard-height.
            // Nothing is resized or moved for it (see applyImeInset), so the
            // bottom bar and every 100dvh layout keep their size and place.
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            boolean imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime()) && ime.bottom > 0;
            if (imeVisible) imeInsetsSeen = true;
            lastImeBottom = imeVisible ? ime.bottom : 0;
            applyImeInset();
            injectSafeAreaCss();
            applyBarsTone();
            // The WebView already sits below the status bar: it must not see a
            // top inset as well, or env(safe-area-inset-top) would add it twice.
            boolean clearTop = !edgeToEdgePage && lastInsetTop > 0;
            if (!imeVisible && !clearTop) return insets;
            try {
                WindowInsetsCompat.Builder out = new WindowInsetsCompat.Builder(insets);
                // The WebView is already shrunk: nothing below the decor may lift
                // the page for the keyboard a second time.
                if (imeVisible) out.setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE);
                if (clearTop) {
                    for (int type : new int[]{ WindowInsetsCompat.Type.statusBars(),
                            WindowInsetsCompat.Type.captionBar(), WindowInsetsCompat.Type.displayCutout() }) {
                        try {
                            Insets in = insets.getInsets(type);
                            out.setInsets(type, Insets.of(in.left, 0, in.right, in.bottom));
                        } catch (Throwable ignored) { /* type not settable on this API level */ }
                    }
                }
                return out.build();
            } catch (Throwable ignored) {
                return insets;
            }
        });
        ViewCompat.requestApplyInsets(decor);
        applyTopStrip();

        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public void onPageCommitVisible(WebView view, String url) {
                injectTopChrome(view);
            }

            @Override
            public void onPageLoaded(WebView webView) {
                applyImeInset();
                injectSafeAreaCss();
                injectTopChrome(webView);
            }
        });
    }

    // F11: crash log lives in internal storage (not external files, which
    // other apps with storage access and the user can read), is capped with
    // simple rotation, and exception text is redacted before it lands:
    // messages can carry URLs (with tokens) and private file paths.
    private static final long CRASH_LOG_MAX_BYTES = 256L * 1024L;

    static String redactCrashText(String text) {
        if (text == null) return "";
        String out = text.replaceAll("https?://\\\\S+", "<url>");
        out = out.replaceAll("/data/\\\\S+", "<path>");
        out = out.replaceAll("/storage/\\\\S+", "<path>");
        out = out.replaceAll("(?i)(api[_-]?key|token|secret|password|authorization)\\\\s*[:=]\\\\s*\\\\S+", "$1=<redacted>");
        return out;
    }

    // Capture any uncaught exception in the app process to a durable file + Logcat so a
    // background/foreground crash (e.g. a widget provider render or the floating service)
    // can be inspected even though the app "just closes". We write first, then
    // delegate to the previous handler so normal crash reporting still runs.
    private void installCrashLogger() {
        try {
            final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
            Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
                try {
                    String nl = System.lineSeparator();
                    StringBuilder sb = new StringBuilder();
                    sb.append("=== NativeKit crash ").append(new java.util.Date()).append(" ===").append(nl);
                    sb.append("thread: ").append(thread == null ? "?" : thread.getName()).append(nl);
                    String stack = redactCrashText(android.util.Log.getStackTraceString(throwable));
                    sb.append(stack).append(nl).append(nl);
                    java.io.File dir = getFilesDir();
                    if (dir != null) {
                        java.io.File f = new java.io.File(dir, "nk_crash.log");
                        if (f.length() > CRASH_LOG_MAX_BYTES) {
                            java.io.File old = new java.io.File(dir, "nk_crash.log.1");
                            if (old.exists()) old.delete();
                            f.renameTo(old);
                        }
                        java.io.FileWriter writer = null;
                        try {
                            writer = new java.io.FileWriter(f, true);
                            writer.write(sb.toString());
                        } finally {
                            if (writer != null) writer.close();
                        }
                    }
                    android.util.Log.e("NativeKit", "Uncaught exception captured:" + nl + stack);
                } catch (Throwable ignored) {}
                if (previous != null) previous.uncaughtException(thread, throwable);
                else android.os.Process.killProcess(android.os.Process.myPid());
            });
        } catch (Throwable ignored) {}
    }

    private void applyBlendWindow() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            getWindow().getAttributes().layoutInDisplayCutoutMode = 1; // SHORT_EDGES
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        applyBlendWindow(); // re-apply if the theme/system reset bar colors
        applyBarsTone();    // and keep the icon tone the page asked for
        // Coming back from another app: forget any size or inset remembered
        // from before and measure everything again, so nothing stale survives.
        appliedImeHeight = -1;
        applyImeInset();
        ViewCompat.requestApplyInsets(getWindow().getDecorView());
        injectSafeAreaCss();
    }

    // FULLSCREEN IMMERSIVE: when HTML content (e.g. a video) calls the HTML5
    // fullscreen API, Android's WebChromeClient.onShowCustomView adds a NEW top-level
    // view onto the decor. With our transparent bars that overlay would let the
    // phone's nav buttons float ON TOP of the page's own bottom buttons. So while
    // fullscreen is active we hide the system bars (immersive sticky: a swipe
    // reveals them translucently and they auto-hide again).
    private boolean decorWatcherArmed = false;
    private android.view.View fullscreenView = null;

    private void installFullscreenImmersiveWatcher() {
        final ViewGroup decorView = (ViewGroup) getWindow().getDecorView();
        decorView.setOnHierarchyChangeListener(new ViewGroup.OnHierarchyChangeListener() {
            @Override public void onChildViewAdded(View parent, View child) {
                if (!decorWatcherArmed || child == decorView) return;
                if (!isTrueFullscreenOverlay(child)) return;
                fullscreenView = child;
                applyImmersive(true);
            }
            @Override public void onChildViewRemoved(View parent, View child) {
                if (!decorWatcherArmed) return;
                if (child == fullscreenView) {
                    fullscreenView = null;
                    applyImmersive(false);
                    applyBlendWindow();
                }
            }
        });
        decorView.post(() -> decorWatcherArmed = true); // ignore the initial layout children
    }

    private boolean isTrueFullscreenOverlay(android.view.View child) {
        if (child.getVisibility() != android.view.View.VISIBLE) return false;
        int h = getWindow().getDecorView().getHeight();
        int w = getWindow().getDecorView().getWidth();
        if (h <= 0 || w <= 0) {
            h = getResources().getDisplayMetrics().heightPixels;
            w = getResources().getDisplayMetrics().widthPixels;
        }
        ViewGroup.LayoutParams lp = child.getLayoutParams();
        if (lp == null) return false;
        boolean matchH = lp.height == ViewGroup.LayoutParams.MATCH_PARENT || lp.height >= (int) (h * 0.7f);
        boolean matchW = lp.width == ViewGroup.LayoutParams.MATCH_PARENT || lp.width >= (int) (w * 0.7f);
        return matchH && matchW;
    }

    // ELEMENT-FULLSCREEN bridge: Chromium WebView handles requestFullscreen() on a
    // plain element INTERNALLY (no onShowCustomView ever fires), so the page tells
    // us via fullscreenchange → this JS interface. Immersive only on TRUE fullscreen.
    private void installImmersiveJsBridge() {
        WebView wv = getBridge() != null ? getBridge().getWebView() : null;
        if (wv == null) return;
        wv.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void setFullscreen(final boolean on) {
                runOnUiThread(() -> applyImmersive(on));
            }

            // System-bar icon tone. The shell samples the page's own background
            // and reports whether it is light or dark, so the clock and the
            // device/navigation buttons stay readable on every page instead of
            // always assuming a dark UI.
            @JavascriptInterface
            public void setBarsTone(final String tone) {
                final boolean lightIcons = "light".equals(tone);
                runOnUiThread(() -> {
                    lightSystemBarIcons = lightIcons;
                    applyBarsTone();
                });
            }

            // Sent by shell/theme-boot.js while the page is still parsing, so the
            // WebView is placed before the first frame is drawn.
            @JavascriptInterface
            public void setEdgeToEdge(final boolean edge) {
                runOnUiThread(() -> applyPageTopMode(edge));
            }

            // Sent by TOP_CHROME_JS on every page: whether it opted in to drawing
            // under the status bar, and the 0xRRGGBB colour at its top edge.
            @JavascriptInterface
            public void setTopChrome(final boolean edge, final int rgb) {
                runOnUiThread(() -> {
                    topStripColor = 0xFF000000 | (rgb & 0xFFFFFF);
                    applyTopStrip();
                    applyPageTopMode(edge);
                    applyBarsTone();
                });
            }
        }, "NativeKitImmersive");
        installProJsBridge(wv);
    }

    /**
     * The three things a WebView cannot do on its own: ask for the microphone,
     * report whether a fingerprint check is possible, and hand a file to another app.
     * One interface, so the
     * page calls a name it can rely on instead of sniffing the platform.
     */
    private void installProJsBridge(final WebView web) {
        if (web == null) return;
        web.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public boolean micGranted() {
                return androidx.core.content.ContextCompat.checkSelfPermission(MainActivity.this,
                        android.Manifest.permission.RECORD_AUDIO)
                        == android.content.pm.PackageManager.PERMISSION_GRANTED;
            }

            @JavascriptInterface
            public void requestMic() {
                runOnUiThread(() -> androidx.core.app.ActivityCompat.requestPermissions(
                        MainActivity.this,
                        new String[]{ android.Manifest.permission.RECORD_AUDIO }, 4301));
            }

            @JavascriptInterface
            public String biometricState() {
                int st = BiometricGate.state(MainActivity.this);
                if (st == BiometricGate.READY) return "ready";
                return st == BiometricGate.NEEDS_ENROLMENT ? "enrol" : "none";
            }

            // F7: no biometric-confirm interface here. The old one ignored its id,
            // answered through one global page callback and showed
            // caller-written prompt text; it had no caller. Approvals use the
            // custom-native plugin's per-call verifyBiometric instead.

            @JavascriptInterface
            public boolean openFile(String path) {
                return FileOpener.open(MainActivity.this, new java.io.File(path));
            }
        }, "NativeKitPro");
    }

    // true = dark icons (light background), false = light icons (dark background).
    private boolean lightSystemBarIcons = false;

    private void applyBarsTone() {
        WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        // Under the WebView's top margin the status bar sits on the painted strip,
        // so its icons follow the strip colour; on an edge-to-edge page they
        // follow the page tone the shell measured, as before.
        controller.setAppearanceLightStatusBars(edgeToEdgePage ? lightSystemBarIcons : isLightColor(topStripColor));
        controller.setAppearanceLightNavigationBars(lightSystemBarIcons);
    }

    private static boolean isLightColor(int color) {
        double r = Color.red(color) / 255.0, g = Color.green(color) / 255.0, b = Color.blue(color) / 255.0;
        r = r <= 0.03928 ? r / 12.92 : Math.pow((r + 0.055) / 1.055, 2.4);
        g = g <= 0.03928 ? g / 12.92 : Math.pow((g + 0.055) / 1.055, 2.4);
        b = b <= 0.03928 ? b / 12.92 : Math.pow((b + 0.055) / 1.055, 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45;
    }

    /** The strip above the WebView (and behind the keyboard) shows the parent. */
    private void applyTopStrip() {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null || !(webView.getParent() instanceof View)) return;
        ((View) webView.getParent()).setBackgroundColor(topStripColor);
    }

    private void applyPageTopMode(boolean edge) {
        if (edge == edgeToEdgePage) return;
        edgeToEdgePage = edge;
        applyImeInset();
        injectSafeAreaCss();
        applyBarsTone();
        // Re-dispatch so the insets the WebView sees match the new placement.
        ViewCompat.requestApplyInsets(getWindow().getDecorView());
    }

    /**
     * Runs on every page the WebView shows, shell or not (a new .html file, an
     * installed app): reports the top colour and the opt-in, keeps reporting
     * when the theme or the page changes, and scrolls the focused field into
     * view when the keyboard opens. Installs itself once per document.
     */
    private static final String TOP_CHROME_JS =
            "(function(){try{var w=window,d=document,b=w.NativeKitImmersive;if(!b||!b.setTopChrome)return;if(w.__nkTopChrome){w.__nkTopChrome();return;}"
            + "var cv=d.createElement('canvas');cv.width=1;cv.height=1;"
            + "var cx=cv.getContext('2d',{willReadFrequently:true});"
            + "function rgba(c){if(!c||!cx)return null;cx.clearRect(0,0,1,1);cx.fillStyle='rgba(0,0,0,0)';cx.fillStyle=c;cx.fillRect(0,0,1,1);return cx.getImageData(0,0,1,1).data;}"
            + "function bgOf(el){while(el&&el.nodeType===1){var p=rgba(getComputedStyle(el).backgroundColor);if(p&&p[3]>200)return p;el=el.parentElement;}return null;}"
            + "function edge(){var m=d.querySelector('meta[name=\\"nk-edge-to-edge\\"]');return !!m&&!/^(off|false|no|0)$/i.test((m.getAttribute('content')||'').trim());}"
            + "function themeColor(){var ms=d.querySelectorAll('meta[name=\\"theme-color\\"]');for(var i=0;i<ms.length;i++){var md=ms[i].getAttribute('media');if(!md||w.matchMedia(md).matches){var p=rgba(ms[i].getAttribute('content'));if(p&&p[3]>200)return p;}}return null;}"
            + "function topColor(){var x=Math.max(1,Math.floor(w.innerWidth/2));"
            + "var el=d.elementFromPoint?d.elementFromPoint(x,1):null;"
            + "var p=bgOf(el)||bgOf(d.body)||bgOf(d.documentElement)||themeColor();if(!p){var dark=w.matchMedia&&w.matchMedia('(prefers-color-scheme: dark)').matches;p=dark?[0,0,0]:[255,255,255];}return (p[0]<<16)|(p[1]<<8)|p[2];}"
            + "var last='';"
            + "function report(){var e=edge(),c=topColor(),k=e+':'+c;if(k===last)return;last=k;b.setTopChrome(e,c);}"
            + "var t=0;"
            + "function soon(){if(t)return;t=setTimeout(function(){t=0;report();},200);}w.__nkTopChrome=function(){last='';report();};report();"
            + "var kb=false;"
            + "function onKeyboard(){var open=d.documentElement.classList.contains('nk-keyboard');if(open&&!kb){var a=d.activeElement;if(a&&(a.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))){setTimeout(function(){try{a.scrollIntoView({block:'nearest',inline:'nearest'});}catch(e){}},80);}}kb=open;}"
            + "if(w.MutationObserver){new MutationObserver(function(){onKeyboard();soon();}).observe(d.documentElement,{attributes:true,childList:true,subtree:true,attributeFilter:['class','style','data-theme','data-mode','hidden','open']});}"
            + "['resize','scroll','pageshow','transitionend'].forEach(function(n){w.addEventListener(n,soon,{passive:true,capture:true});});d.addEventListener('visibilitychange',soon);try{w.matchMedia('(prefers-color-scheme: dark)').addEventListener('change',soon);}catch(e){}}catch(e){}})();";

    private void injectTopChrome(WebView webView) {
        if (webView == null) return;
        try { webView.evaluateJavascript(TOP_CHROME_JS, null); } catch (Throwable ignored) {}
    }

    private void applyImmersive(boolean active) {
        WindowInsetsControllerCompat ic = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        if (active) {
            ic.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            ic.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            ic.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    private int appliedImeHeight = -1;

    /** The WebView's top margin: the status bar, unless the page draws under it. */
    private int currentTopMargin() {
        return edgeToEdgePage ? 0 : Math.max(0, lastInsetTop);
    }

    /** The keyboard's bottom inset in px from the one source this device uses. */
    private int currentImeBottom() {
        return imeInsetsSeen ? lastImeBottom : fallbackImeBottom;
    }

    /**
     * The keyboard never changes the WebView's size. It always fills its parent
     * (below the status bar strip): the bottom bar and 100dvh layouts therefore
     * stay exactly where they are after an app switch or a keyboard open/close,
     * and the keyboard just covers the bottom of the page like in a browser.
     * Only the keyboard's height is kept, for the page to scroll fields into view.
     */
    private void applyImeInset() {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;
        android.view.ViewGroup.LayoutParams params = webView.getLayoutParams();
        if (params == null) return;

        int topMargin = currentTopMargin();
        int imeBottom = Math.max(0, currentImeBottom());
        // Full height the keyboard covers, from the bottom edge of the screen:
        // the WebView ends at the screen's bottom edge, so this is what the page needs.
        lastKeyboardHeight = imeBottom;
        int height = android.view.ViewGroup.LayoutParams.MATCH_PARENT;
        if (appliedImeHeight == height && appliedTopMargin == topMargin
                && params.height == height) return;
        appliedImeHeight = height;
        appliedTopMargin = topMargin;
        if (params instanceof ViewGroup.MarginLayoutParams) {
            ((ViewGroup.MarginLayoutParams) params).topMargin = topMargin;
        }
        params.height = height;
        webView.setLayoutParams(params);
        webView.requestLayout();
    }

    /**
     * Safety net for devices that never dispatch IME window insets to the view
     * tree: the visible display frame still knows how much the keyboard covers
     * (adjustResize makes it include the IME). As soon as the insets report the
     * keyboard even once, they win and this listener does nothing, so the two
     * sources can never fight over the WebView's height.
     */
    private void installImeFallback() {
        View root = getWindow().getDecorView();
        root.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
            if (imeInsetsSeen) return;
            android.graphics.Rect frame = new android.graphics.Rect();
            root.getWindowVisibleDisplayFrame(frame);
            int obscured = root.getHeight() - frame.bottom;
            int threshold = Math.round(120 * getResources().getDisplayMetrics().density);
            int keyboard = obscured >= threshold ? obscured : 0;
            if (keyboard == fallbackImeBottom) return;
            fallbackImeBottom = keyboard;
            applyImeInset();
            injectSafeAreaCss();
        });
    }

    private void injectSafeAreaCss() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        float density = getResources().getDisplayMetrics().density;
        // Below-the-status-bar pages (the default) have no top inset left to
        // clear; only a page that opted in to edge-to-edge gets the real one.
        int top = edgeToEdgePage ? Math.round(lastInsetTop / density) : 0;
        int right = Math.round(lastInsetRight / density);
        boolean keyboardOpen = currentImeBottom() > 0;
        // The bottom inset never changes with the keyboard: the bar keeps its
        // exact height, the keyboard just covers it.
        int bottom = Math.round(lastInsetBottom / density);
        int left = Math.round(lastInsetLeft / density);
        int keyboard = keyboardOpen ? Math.max(1, Math.round(lastKeyboardHeight / density)) : 0;
        String script = String.format(Locale.US,
                "(function(){try{var s=document.documentElement.style;"
                        + "s.setProperty('--safe-area-inset-top','%dpx');"
                        + "s.setProperty('--safe-area-inset-right','%dpx');"
                        + "s.setProperty('--safe-area-inset-bottom','%dpx');"
                        + "s.setProperty('--safe-area-inset-left','%dpx');"
                        + "s.setProperty('--keyboard-height','%dpx');"
                        + "s.setProperty('--keyboard-visible','%d');"
                        + "var h=document.documentElement;"
                        + "if(h){h.classList.toggle('nk-keyboard',%d===1);}"
                        + "}catch(e){}})();",
                top, right, bottom, left, keyboard, keyboard > 0 ? 1 : 0, keyboard > 0 ? 1 : 0);
        getBridge().executeOnMainThread(() -> {
            WebView webView = getBridge().getWebView();
            if (webView != null) webView.evaluateJavascript(script, null);
        });
    }
}
`;
}

async function configureIOS() {
  const iosDir = path.join(root, 'ios/App');
  if (!(await exists(iosDir))) throw new Error('ios/ নেই—আগে npm run native:init চালান।');

  await fs.writeFile(path.join(iosDir, 'App/AppDelegate.swift'), appDelegate());
  await fs.writeFile(path.join(iosDir, 'App/Info.plist'), infoPlist());

  const projectPath = path.join(iosDir, 'App.xcodeproj/project.pbxproj');
  let project = await fs.readFile(projectPath, 'utf8');
  project = project
    .replace(/PRODUCT_BUNDLE_IDENTIFIER = [^;]+;/g, `PRODUCT_BUNDLE_IDENTIFIER = ${config.app.id};`)
    .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${config.app.versionName};`)
    .replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${config.app.buildNumber};`)
    .replace(/IPHONEOS_DEPLOYMENT_TARGET = [^;]+;/g, `IPHONEOS_DEPLOYMENT_TARGET = ${config.ios.deploymentTarget};`);

  project = project.replace(/^\s*DEVELOPMENT_TEAM = .*;\n/gm, '');
  if (config.ios.teamId) {
    project = project.replace(/(CODE_SIGN_STYLE = Automatic;)/g, `$1\n\t\t\t\tDEVELOPMENT_TEAM = ${config.ios.teamId};`);
  }
  await fs.writeFile(projectPath, project);
}

await configureAndroid();
await configureIOS();
console.log('✓ app.config.json থেকে Android ও iOS native configuration লেখা হয়েছে');
