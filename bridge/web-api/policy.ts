/**
 * Policy data for the mini-app web-platform APIs (WEB_API_TODO.md), one entry per item.
 * Pure data: mini-app-native-policy.ts derives the capability list, method/event ->
 * capability tables, handle keys and prompt texts from it (and renders them into the
 * generated Java/Swift tables); mini-app-rate-limit.ts takes the tiers; mini-app-panel.ts and
 * app.config.schema.json take the labels.
 *
 * kind:
 * - entry:  the call the user approves in the host's trusted prompt (policy key gets the
 *           capability's ask/allow/block decision; it starts at ask and is never allowed by default).
 * - handle: a follow-up on something the entry call granted in this session (open file,
 *           connected device, running recognition). No prompt; still refused while the
 *           capability is blocked or the app is disabled; host JS checks the handle.
 */
export type WebApiPolicyKind = 'entry' | 'handle';
export type WebApiRateTier = 'light' | 'medium' | 'userVisible';
export type WebApiPolicyMethod = { kind: WebApiPolicyKind; tier: WebApiRateTier; prompt?: string };
export type WebApiPolicyItem = {
  /** Capability key (also the per-app policy key prefix). */
  capability: string;
  /** Short label for the control panel. */
  label: string;
  /** One line for app.config.schema.json and the panel. */
  description: string;
  /** Broker methods of this item. */
  methods: Record<string, WebApiPolicyMethod>;
  /** `@subscribe` events of this item (event name, policy key is `events.<name>`). */
  events?: Record<string, Omit<WebApiPolicyMethod, 'tier'>>;
};

export const WEB_API_POLICY_ITEMS: readonly WebApiPolicyItem[] = Object.freeze<WebApiPolicyItem[]>([
  {
    capability: 'shareFiles', label: 'Share files', description: 'Share files the app made through the system share sheet (navigator.share with files)',
    methods: {
      'share.files': { kind: 'entry', tier: 'userVisible', prompt: 'Share files from this app through the system share sheet' },
      // Uploads the bytes of the files to share in chunks (one broker message is limited to
      // ~2 MB); grants nothing: the share sheet itself is still the entry call above.
      'share.stage': { kind: 'handle', tier: 'light' },
    },
  },
  {
    capability: 'networkInformation', label: 'Network information', description: 'Read the connection type, estimated speed and data-saver state (navigator.connection)',
    methods: {},
    events: { 'networkInformation.change': { kind: 'entry', prompt: 'See your connection type, estimated speed and data-saver setting' } },
  },
  {
    capability: 'storageManager', label: 'Storage', description: "Read this app's storage use and keep its data from automatic cleanup (navigator.storage)",
    methods: {
      'storageManager.persist': { kind: 'entry', tier: 'userVisible', prompt: "Keep this app's data on this device until you remove it" },
      'storageManager.estimate': { kind: 'handle', tier: 'light' },
      'storageManager.persisted': { kind: 'handle', tier: 'light' },
    },
  },
  {
    capability: 'fileSystemAccess', label: 'Files and folders', description: 'Open, save and edit files and folders you pick (File System Access API)',
    methods: {
      'fileSystem.showOpenFilePicker': { kind: 'entry', tier: 'userVisible', prompt: 'Open files you pick on this device' },
      'fileSystem.showSaveFilePicker': { kind: 'entry', tier: 'userVisible', prompt: 'Save a file where you pick on this device' },
      'fileSystem.showDirectoryPicker': { kind: 'entry', tier: 'userVisible', prompt: 'Open a folder you pick on this device, with everything in it' },
      'fileSystem.read': { kind: 'handle', tier: 'light' },
      'fileSystem.write': { kind: 'handle', tier: 'light' },
      'fileSystem.list': { kind: 'handle', tier: 'medium' },
      'fileSystem.getEntry': { kind: 'handle', tier: 'medium' },
      'fileSystem.removeEntry': { kind: 'handle', tier: 'medium' },
      // readwrite on a handle opened read-only: the system picker (a folder) is the consent.
      'fileSystem.requestPermission': { kind: 'handle', tier: 'userVisible' },
      'fileSystem.release': { kind: 'handle', tier: 'light' },
    },
  },
  {
    capability: 'webPush', label: 'Push messages', description: 'Receive push messages from its server while it is open (NativeKit.webPush)',
    methods: {
      'webPush.subscribe': { kind: 'entry', tier: 'userVisible', prompt: 'Receive push messages from its server' },
      'webPush.getSubscription': { kind: 'handle', tier: 'light' },
      'webPush.unsubscribe': { kind: 'handle', tier: 'medium' },
    },
    events: { 'webPush.message': { kind: 'handle' } },
  },
  {
    capability: 'backgroundSync', label: 'Background sync', description: 'Run a deferred task once the device is online (NativeKit.backgroundSync)',
    methods: {
      'backgroundSync.register': { kind: 'entry', tier: 'medium', prompt: 'Finish tasks once your device is back online' },
      'backgroundSync.getTags': { kind: 'handle', tier: 'light' },
      'backgroundSync.unregister': { kind: 'handle', tier: 'light' },
    },
    events: { 'backgroundSync.sync': { kind: 'handle' } },
  },
  {
    capability: 'speechRecognition', label: 'Speech recognition', description: 'Turn what you say into text with the device speech recognizer (SpeechRecognition); see and choose downloadable voice language packs (NativeKit.voice)',
    methods: {
      'speechRecognition.stop': { kind: 'handle', tier: 'light' },
      'speechRecognition.abort': { kind: 'handle', tier: 'light' },
      // Read-only pack/selection status; refused while the capability is blocked.
      'voice.status': { kind: 'handle', tier: 'light' },
      // Opens the host pack sheet (download / select / system voice is the user's tap).
      'voice.choosePack': { kind: 'entry', tier: 'userVisible', prompt: 'Choose the voice language pack for this app' },
    },
    events: { 'speechRecognition.session': { kind: 'entry', prompt: 'Use the microphone to turn what you say into text' } },
  },
  {
    capability: 'speechSynthesis', label: 'Text to speech', description: 'Read text aloud with the device voices (speechSynthesis)',
    methods: {
      'speechSynthesis.getVoices': { kind: 'handle', tier: 'light' },
      'speechSynthesis.cancel': { kind: 'handle', tier: 'light' },
      'speechSynthesis.pause': { kind: 'handle', tier: 'light' },
      'speechSynthesis.resume': { kind: 'handle', tier: 'light' },
    },
    events: { 'speechSynthesis.utterance': { kind: 'entry', prompt: 'Read text aloud with the device voice' } },
  },
  {
    capability: 'wakeLock', label: 'Keep screen on', description: 'Keep the screen on while the app is open (Screen Wake Lock)',
    methods: {
      'wakeLock.request': { kind: 'entry', tier: 'medium', prompt: 'Keep your screen on while this app is open' },
      'wakeLock.release': { kind: 'handle', tier: 'light' },
    },
  },
  {
    capability: 'mediaSession', label: 'Media controls', description: 'Show playback controls on the lock screen and in the notification shade (Media Session)',
    methods: { 'mediaSession.update': { kind: 'handle', tier: 'light' } },
    events: { 'mediaSession.actions': { kind: 'entry', prompt: 'Show media controls on your lock screen and notification shade' } },
  },
  {
    capability: 'screenOrientation', label: 'Screen orientation', description: 'Lock the screen to portrait or landscape while the app is open (Screen Orientation)',
    methods: {
      'screenOrientation.lock': { kind: 'entry', tier: 'light', prompt: 'Lock your screen orientation while this app is open' },
      'screenOrientation.unlock': { kind: 'handle', tier: 'light' },
    },
  },
  {
    capability: 'pictureInPicture', label: 'Picture-in-picture', description: 'Keep playing a video in a small floating window (Picture-in-Picture)',
    methods: {
      'pictureInPicture.enter': { kind: 'entry', tier: 'userVisible', prompt: 'Play video in a floating picture-in-picture window' },
      'pictureInPicture.exit': { kind: 'handle', tier: 'light' },
    },
    events: { 'pictureInPicture.changes': { kind: 'handle' } },
  },
  {
    capability: 'nfc', label: 'NFC', description: 'Read and write NFC tags held to the device (Web NFC)',
    methods: {
      'nfc.write': { kind: 'entry', tier: 'userVisible', prompt: 'Write to an NFC tag you hold to your device' },
      'nfc.makeReadOnly': { kind: 'entry', tier: 'userVisible', prompt: 'Make an NFC tag you hold to your device permanently read-only' },
      'nfc.cancel': { kind: 'handle', tier: 'light' },
    },
    events: { 'nfc.scan': { kind: 'entry', prompt: 'Read NFC tags you hold to your device' } },
  },
  {
    capability: 'clipboardRead', label: 'Read clipboard', description: 'Read text you copied (Clipboard read)',
    methods: { 'clipboardRead.read': { kind: 'entry', tier: 'userVisible', prompt: 'Read the text you copied to the clipboard' } },
  },
  {
    capability: 'contactPicker', label: 'Contact picker', description: 'Let you pick a contact to share with the app (Contact Picker)',
    methods: { 'contacts.select': { kind: 'entry', tier: 'userVisible', prompt: 'Let you pick a contact to share with this app' } },
  },
  {
    capability: 'badging', label: 'App badge', description: 'Show a count or dot on the app icon in Home and More (Badging)',
    methods: {
      'badging.set': { kind: 'entry', tier: 'light', prompt: 'Show a badge on this app\'s icon' },
      'badging.clear': { kind: 'handle', tier: 'light' },
    },
  },
  {
    capability: 'barcodeDetector', label: 'Barcode scanning', description: 'Find barcodes and QR codes in images the app already has (BarcodeDetector)',
    methods: { 'barcodeDetector.detect': { kind: 'entry', tier: 'light', prompt: 'Scan images for barcodes and QR codes' } },
  },
  {
    // No entry call: the host chooser that opens the app for a share IS the user's decision
    // (only apps with a matching share_target that do not block shareTarget are listed).
    capability: 'shareTarget', label: 'Receive shares', description: 'Receive text, links and files you share to the app from other apps (Web Share Target)',
    methods: {
      'shareTarget.files': { kind: 'handle', tier: 'light' },
      'shareTarget.read': { kind: 'handle', tier: 'light' },
    },
  },
  {
    capability: 'bluetooth', label: 'Bluetooth devices', description: 'Connect to Bluetooth Low Energy devices you pick and talk to them (Web Bluetooth)',
    methods: {
      'bluetooth.requestDevice': { kind: 'entry', tier: 'userVisible', prompt: 'Find and connect to a Bluetooth device you pick' },
      'bluetooth.getAvailability': { kind: 'entry', tier: 'light', prompt: 'Check whether this device has Bluetooth' },
      'bluetooth.connect': { kind: 'handle', tier: 'medium' },
      'bluetooth.disconnect': { kind: 'handle', tier: 'light' },
      'bluetooth.getPrimaryServices': { kind: 'handle', tier: 'light' },
      'bluetooth.getCharacteristics': { kind: 'handle', tier: 'light' },
      'bluetooth.readValue': { kind: 'handle', tier: 'light' },
      'bluetooth.writeValue': { kind: 'handle', tier: 'light' },
      'bluetooth.startNotifications': { kind: 'handle', tier: 'light' },
      'bluetooth.stopNotifications': { kind: 'handle', tier: 'light' },
      'bluetooth.forget': { kind: 'handle', tier: 'light' },
    },
    events: { 'bluetooth.events': { kind: 'handle' } },
  },
  {
    capability: 'serial', label: 'USB serial devices', description: 'Talk to a USB serial device (CDC-ACM) you plug in and pick (NativeKit.serial)',
    methods: {
      'serial.requestPort': { kind: 'entry', tier: 'userVisible', prompt: 'Connect to a USB serial device you pick' },
      'serial.getPorts': { kind: 'handle', tier: 'light' },
      'serial.getInfo': { kind: 'handle', tier: 'light' },
      'serial.open': { kind: 'handle', tier: 'medium' },
      'serial.write': { kind: 'handle', tier: 'light' },
      'serial.setSignals': { kind: 'handle', tier: 'light' },
      'serial.close': { kind: 'handle', tier: 'light' },
      'serial.forget': { kind: 'handle', tier: 'light' },
    },
    events: { 'serial.data': { kind: 'handle' } },
  },
]);

/** Standard web APIs that are deliberately NOT shimmed (WEB_API_SHIM_SKIPPED), with the reason. */
export const WEB_API_SKIPPED: Readonly<Record<string, string>> = Object.freeze({
  PaymentRequest: 'Web Payments: no payment handler on Android WebView and no host payment backend; a fake sheet would mislead users.',
  'ServiceWorkerRegistration.pushManager': 'Real service-worker Push: mini apps register a real service worker (fetch + Cache Storage, item 20), but WebView has no push service, Background Sync, Periodic Sync or Background Fetch; push and sync stay NativeKit.webPush / NativeKit.backgroundSync events.',
  SharedWorker: 'SharedWorker: Android WebView does not ship it; not faked. NativeKit.webRuntime.capabilities().sharedWorker reports real support.',
  'navigator.hid': 'WebHID: Android exposes no HID host API to apps for arbitrary devices.',
  'navigator.gpu': 'WebGPU: needs GPU support inside WebView itself; it cannot be shimmed.',
  'navigator.usb': 'WebUSB: not offered; USB serial is exposed as NativeKit.serial only.',
  'navigator.serial': 'Web Serial: not faked; USB OTG serial is NativeKit.serial (CDC-ACM only).',
});
