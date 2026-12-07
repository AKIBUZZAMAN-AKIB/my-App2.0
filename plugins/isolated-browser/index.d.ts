import type { Plugin, PluginListenerHandle } from '@capacitor/core';

export interface StageMetadata {
  appId: string;
  integrity: string;
  entry: string;
  fileCount: number;
  totalBytes: number;
}

export interface IsolatedBrowserEvent {
  sessionId: string;
  appId?: string;
  token?: string;
  origin?: string;
  request?: string;
  state?: string;
  reason?: string;
  /** Set by the native policy gate on calls it let through: stored_allow, allow_once, allow_always, or control. */
  authorization?: string;
  policyMethod?: string;
  policyCapability?: string;
}

export interface NativeKitIsolatedBrowserPlugin extends Plugin {
  runtimeInfo(): Promise<{ supported: boolean; platform: string; apiLevel?: number; persistentPartitions: boolean; profilePartitions?: boolean; completeSiteDataDeletion?: boolean; /** Mini apps that may be open at once (Android: one per process slot, 6; iOS: 1). Missing = 1. */ maxConcurrentSessions?: number }>;
  isStaged(options: { appId: string; integrity: string }): Promise<{ staged: boolean }>;
  beginStage(options: StageMetadata): Promise<{ stageId: string }>;
  writeStageChunk(options: { stageId: string; path: string; offset: number; data: string; final: boolean }): Promise<{ bytesWritten: number }>;
  commitStage(options: { stageId: string }): Promise<{ origin: string }>;
  abortStage(options: { stageId: string }): Promise<void>;
  removeStagedApp(options: { appId: string }): Promise<void>;
  open(options: {
    sessionId: string;
    token: string;
    appId: string;
    title: string;
    integrity: string;
    entry: string;
    /** Optional "?k=v" the entry opens with (Web Share Target, Android only). */
    startQuery?: string;
    bootstrap: string;
    allowedHosts: string[];
    allowDirectNetwork: boolean;
    /** Hosts the user blocked for this app; refused by the renderer in every network mode. */
    blockedHosts?: string[];
    /** Per-app network mode: 'sandboxed' blocks all remote traffic, 'hosts' allows approved hosts, 'full' allows open HTTPS/WSS internet (owner-approved). */
    networkMode?: 'sandboxed' | 'hosts' | 'full';
    /** When true, media may autoplay without a user gesture in this isolated renderer. */
    mediaAutoplay?: boolean;
    /** Android host proxy: readable (CORS) answers for every non-blocked host (default true). */
    proxyReadAccess?: boolean;
    /**
     * Opt-in cross-origin isolation. When true the Android host sends COOP: same-origin and
     * COEP (credentialless on WebView 110+, else require-corp) on the app's documents and
     * workers. Default false: no COOP and no COEP, like a normal site.
     */
    crossOriginIsolated?: boolean;
    /** Status/navigation bar icon contrast for the isolated window. Default 'dark' = dark bars with light icons. */
    colorScheme?: 'dark' | 'light';
    hangTerminationDelayMs: number;
    /**
     * Host-only: open sessions whose process slot must not be recycled for this launch
     * (the opener of a launch-on-message, sessions with a pending apps.request). The
     * Android host otherwise recycles the least-recently-used background app when all
     * six slots are in use. Ignored on iOS.
     */
    protectedSessionIds?: string[];
    /**
     * Android host watchdog budgets for the app's process slot. A slot over budget for
     * `warnAfterSamples` consecutive samples gets a 'resourceWarning' status; after
     * `killAfterSamples` it is killed and reported as 'processGone'. Ignored on iOS.
     */
    resourceWatchdog?: {
      enabled?: boolean;
      sampleIntervalMs?: number;
      foregroundMemoryBudgetMb?: number;
      backgroundMemoryBudgetMb?: number;
      foregroundCpuBudgetPercent?: number;
      backgroundCpuBudgetPercent?: number;
      warnAfterSamples?: number;
      killAfterSamples?: number;
    };
  }): Promise<{ origin: string; /** Android: the process slot the host assigned. */ slot?: number }>;
  openUrl(options: {
    sessionId: string;
    url: string;
    title?: string;
    allowedHosts: string[];
    /** Inject the in-page agent (default true on Android). */
    pageAgent?: boolean;
    /** BCP-47 tag for the in-page agent UI, e.g. "en-US". */
    pageAgentLanguage?: string;
    /** Default search engine id for the in-browser address bar (google, bing, duckduckgo, ...). */
    searchEngine?: string;
    /** Keyword suggestions in the in-browser address bar (default true). */
    searchSuggestions?: boolean;
    /** JSON object of Opera-style browser settings (adBlock, trackerBlock, dataSaver, nightMode, search-view toggles). */
    browserPrefs?: string;
  }): Promise<{ sessionId: string }>;
  closeUrl(options: { sessionId: string }): Promise<void>;
  requestPermission(options: {
    sessionId: string;
    requestId: string;
    appName: string;
    capability: string;
    method: string;
    argumentSummary: string;
    timeoutMs: number;
  }): Promise<{ shown: true; action: 'allow_once' | 'allow_always' | 'block_once' | 'block_always' }>;
  dismissPermission(options: { sessionId: string; requestId: string }): Promise<void>;
  postMessage(options: { sessionId: string; message: string }): Promise<void>;
  close(options: { sessionId: string }): Promise<void>;
  /** Reply to an isolatedBrowserPanelRequest from the native mini-app control panel. */
  panelResponse(options: { sessionId: string; requestId: string; result?: string; error?: string }): Promise<void>;
  /** Deletes an app's isolated WebView site data (cookies, storage, cache); the app must be closed. */
  clearSiteData(options: { appId: string }): Promise<void>;
  /** Android: deletes the app's WebView HTTP cache and host proxy cache (the app must be closed). */
  clearAppCache?(options: { appId: string }): Promise<void>;
  /** Android: real bytes of one app — bundle files, WebView profile data, WebView + proxy cache. */
  appStorageUsage?(options: { appId: string }): Promise<{ bundle: number; data: number; cache: number }>;
  /**
   * Native mini-app policy store (Android: Keystore-encrypted SharedPreferences, iOS:
   * Keychain). Host JS reads it and requests changes; it never grants: register only
   * produces ask/block, lowering applies at once, raising waits for the user in native
   * trusted UI. Every isolated broker call is decided natively before JS sees it.
   */
  policyRegister(options: { appId: string; integrity: string; requestedCapabilities: string[]; legacy?: Record<string, unknown> }): Promise<{ policy: NativeMiniAppPolicy }>;
  policyGet(options: { appId: string }): Promise<{ policy: NativeMiniAppPolicy | null }>;
  policySetDecision(options: { appId: string; appName?: string; capability?: string; method?: string; decision: 'allow' | 'ask' | 'block' | 'inherit' }): Promise<{ policy: NativeMiniAppPolicy }>;
  policySetEnabled(options: { appId: string; appName?: string; enabled: boolean }): Promise<{ policy: NativeMiniAppPolicy }>;
  /** Key-based shared storage: native trusted UI confirms, then native stores the reader's sread:/swrite: grants. */
  policyAddShareGrant(options: { appId: string; appName?: string; owner: string; ownerName?: string; store: string; access: 'read' | 'write' | 'readwrite' }): Promise<{ policy: NativeMiniAppPolicy }>;
  /** Removes a reader's sread:/swrite: grants for one owner store. Never prompts. */
  policyRemoveShareGrant(options: { appId: string; owner: string; store: string; access?: 'read' | 'write' | 'readwrite' }): Promise<{ policy: NativeMiniAppPolicy | null }>;
  /** Iframe fallback: the native gate decides (and prompts for) one call. Rejects when denied. */
  authorizeCall(options: { appId: string; appName?: string; method: string; argumentSummary?: string }): Promise<{ authorization: 'stored_allow' | 'allow_once' | 'allow_always'; capability: string }>;
  addListener(eventName: 'isolatedBrowserRequest', listenerFunc: (event: IsolatedBrowserEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'isolatedBrowserStatus', listenerFunc: (event: IsolatedBrowserEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'isolatedBrowserPanelRequest', listenerFunc: (event: IsolatedBrowserPanelRequestEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'isolatedBrowserPolicyDecision', listenerFunc: (event: IsolatedBrowserPolicyDecisionEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'remoteBrowserStatus', listenerFunc: (event: IsolatedBrowserEvent) => void): Promise<PluginListenerHandle>;
  /** Slot window events (PiP changed, NFC tag read, ...). appId/sessionId come from the host session record. */
  addListener(eventName: 'isolatedBrowserSlotEvent', listenerFunc: (event: IsolatedBrowserSlotEvent) => void): Promise<PluginListenerHandle>;
  /** Host -> slot window control, only after the host authorized the mini app's call. Rejects with code UNAVAILABLE / NOT_SUPPORTED / ... */
  slotControl(options: { sessionId: string; action: string; args?: Record<string, unknown> }): Promise<Record<string, any>>;
}

export interface IsolatedBrowserSlotEvent {
  sessionId: string;
  appId: string;
  event: 'pip.changed' | 'nfc.reading' | 'nfc.readingerror' | 'visibility.changed';
  data: Record<string, any>;
}

/**
 * Host-process web-platform backing. Every method is called by host JS only, after the
 * mini app's call passed the native policy gate and the host's trusted prompt. Methods that
 * open system UI (pickers, choosers) show it above the mini app through a one-time trampoline.
 */
export interface WebPlatformShareFile {
  /** Plain file name, no path separators. */
  name: string;
  /** MIME type. */
  type: string;
  /** Base64 file bytes. */
  data: string;
}

export type WebPlatformFsEntryKind = 'file' | 'directory';

export interface WebPlatformFsPickedEntry {
  /** SAF document (or tree document) URI. */
  uri: string;
  kind: WebPlatformFsEntryKind;
  name: string;
  writable: boolean;
}

export interface WebPlatformSpeechVoice {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
}

/** One `webPlatformEvent`: speech recognition / synthesis progress, routed by channel + id. */
export interface WebPlatformEvent {
  channel: string;
  id: string;
  type: string;
  data?: any;
}

export interface NativeKitWebPlatformPlugin extends Plugin {
  info(): Promise<{ platform: 'android'; apiLevel: number }>;
  /** Drops every native resource (file handles, writers, recognitions, utterances) of a closed session. */
  releaseSession(options: { sessionId: string }): Promise<void>;

  // 1. Web Share with files
  /** Opens the system share sheet. `completed` is false when the user closed it without a target. */
  shareFiles(options: { files: WebPlatformShareFile[]; title?: string; text?: string; url?: string }): Promise<{ completed: boolean }>;

  // 2. Network Information
  networkInfo(): Promise<{ type: 'none' | 'wifi' | 'ethernet' | 'cellular' | 'bluetooth' | 'unknown'; downlinkKbps?: number; saveData?: boolean }>;

  // 3. StorageManager
  /** Reads the app's persisted flag; with `persist` set, stores it first. */
  storagePersist(options: { appId: string; persist?: boolean }): Promise<{ persisted: boolean }>;

  // 4. File System Access (SAF)
  /** `entries` is empty when the user canceled the picker. */
  fsPick(options: { appId: string; sessionId: string; mode: 'open' | 'save' | 'directory'; multiple?: boolean; mimeTypes: string[]; suggestedName?: string; writeAccess?: boolean; initialUri?: string }): Promise<{ entries: WebPlatformFsPickedEntry[] }>;
  /** Reads at most 1 MiB from `offset`; `data` is Base64. */
  fsRead(options: { uri: string; offset: number; length: number }): Promise<{ data: string; size: number; type: string; lastModified: number }>;
  fsWriteBegin(options: { uri: string; keepExistingData?: boolean; maxBytes?: number }): Promise<{ writer: string; size: number }>;
  /** `data` is Base64. */
  fsWriteChunk(options: { writer: string; position: number; data: string; maxBytes?: number }): Promise<{ size: number }>;
  fsWriteTruncate(options: { writer: string; size: number; maxBytes?: number }): Promise<void>;
  fsWriteCommit(options: { writer: string }): Promise<void>;
  fsWriteAbort(options: { writer: string }): Promise<void>;
  fsList(options: { uri: string }): Promise<{ entries: Array<{ name: string; kind: WebPlatformFsEntryKind }> }>;
  fsGetEntry(options: { uri: string; name: string; kind: WebPlatformFsEntryKind; create?: boolean }): Promise<{ uri: string; name: string; writable: boolean }>;
  fsRemoveEntry(options: { uri: string; name: string; recursive?: boolean }): Promise<void>;
  /** Releases persisted SAF URI grants. */
  fsRelease(options: { uris: string[] }): Promise<void>;

  // 6. SpeechRecognition (results arrive as webPlatformEvent, channel 'speechRecognition')
  speechRecognitionStart(options: { id: string; sessionId: string; lang?: string; continuous?: boolean; interimResults?: boolean; maxAlternatives?: number }): Promise<void>;
  speechRecognitionStop(options: { id: string }): Promise<void>;
  speechRecognitionAbort(options: { id: string }): Promise<void>;

  // 7. speechSynthesis (progress arrives as webPlatformEvent, channel 'speechSynthesis')
  ttsVoices(): Promise<{ voices: WebPlatformSpeechVoice[] }>;
  ttsSpeak(options: { id: string; sessionId?: string; text: string; lang?: string; voiceURI?: string; rate?: number; pitch?: number; volume?: number }): Promise<void>;
  ttsStop(options: { id: string }): Promise<void>;
  ttsPause(options: { id: string }): Promise<void>;
  ttsResume(options: { id: string }): Promise<void>;

  // 9. Media Session (presses arrive as webPlatformEvent, channel 'mediaSession', type 'action')
  mediaSessionStart(options: { id: string; sessionId: string; appName: string }): Promise<void>;
  /** `artwork` is Base64 image bytes; `actions` are the MediaSessionAction names the page handles. */
  mediaSessionUpdate(options: { id: string; title: string; artist: string; album: string; artwork: string; artworkType: string; state: string; duration: number; position: number; rate: number; actions: string[] }): Promise<void>;
  mediaSessionStop(options: { id: string }): Promise<void>;

  // 11. Clipboard read
  clipboardRead(): Promise<{ text?: string; html?: string }>;
  // 12. Contact Picker (resolves { contacts: [] } on cancel)
  contactsSelect(options: { properties: string[] }): Promise<{ contacts: Array<{ name?: string[]; email?: string[]; tel?: string[]; address?: Array<Record<string, unknown>> }> }>;

  // 14. BarcodeDetector (image: Base64 JPEG / PNG bytes)
  barcodeFormats(): Promise<{ formats: string[] }>;
  barcodeDetect(options: { image: string; formats: string[] }): Promise<{ barcodes: Array<{ rawValue: string; format: string; boundingBox: { x: number; y: number; width: number; height: number }; cornerPoints: Array<{ x: number; y: number }> }> }>;
  // Item 16: Web Share Target.
  shareTargetPending(): Promise<{ share?: { shareId: string; title?: string; text?: string; url?: string; files: Array<{ name: string; type: string; size: number }> } }>;
  shareTargetChoose(options: { shareId: string; apps: Array<{ id: string; name: string }> }): Promise<{ appId?: string }>;
  shareTargetRead(options: { shareId: string; index: number; offset: number; length: number }): Promise<{ data: string; eof: boolean }>;
  shareTargetDiscard(options: { shareId: string }): Promise<void>;
  // Item 17: Web Bluetooth. Ids are per session; services "uuid#instance", characteristics "service/uuid#instance".
  bluetoothAvailability(): Promise<{ available: boolean }>;
  bluetoothRequestDevice(options: { sessionId: string; appName: string; filters: unknown[]; acceptAllDevices: boolean }): Promise<{ deviceId?: string; name?: string }>;
  bluetoothConnect(options: { sessionId: string; deviceId: string }): Promise<void>;
  bluetoothDisconnect(options: { sessionId: string; deviceId: string }): Promise<void>;
  bluetoothForget(options: { sessionId: string; deviceId: string }): Promise<void>;
  bluetoothServices(options: { sessionId: string; deviceId: string }): Promise<{ services: Array<{ uuid: string; id: string }> }>;
  bluetoothCharacteristics(options: { sessionId: string; deviceId: string; service: string }): Promise<{ characteristics: Array<{ uuid: string; id: string; properties: Record<string, boolean> }> }>;
  bluetoothRead(options: { sessionId: string; deviceId: string; characteristic: string }): Promise<{ value: string }>;
  bluetoothWrite(options: { sessionId: string; deviceId: string; characteristic: string; value: string; mode: 'default' | 'with' | 'without' }): Promise<void>;
  bluetoothNotify(options: { sessionId: string; deviceId: string; characteristic: string; enable: boolean }): Promise<void>;
  // Item 19: USB OTG serial (CDC-ACM).
  serialRequestPort(options: { sessionId: string; appName: string; filters: Array<{ usbVendorId?: number; usbProductId?: number }> }): Promise<{ portId?: string; usbVendorId?: number; usbProductId?: number }>;
  serialOpen(options: { sessionId: string; portId: string; baudRate: number; dataBits: number; stopBits: number; parity: 'none' | 'even' | 'odd'; bufferSize: number; flowControl: 'none' }): Promise<void>;
  serialWrite(options: { sessionId: string; portId: string; data: string }): Promise<{ written: number }>;
  serialSetSignals(options: { sessionId: string; portId: string; dataTerminalReady?: boolean; requestToSend?: boolean; break?: boolean }): Promise<void>;
  serialClose(options: { sessionId: string; portId: string }): Promise<void>;
  serialForget(options: { sessionId: string; portId: string }): Promise<void>;

  addListener(eventName: 'webPlatformEvent', listenerFunc: (event: WebPlatformEvent) => void): Promise<PluginListenerHandle>;
}

export declare const NativeKitWebPlatform: NativeKitWebPlatformPlugin;

export interface IsolatedBrowserPanelRequestEvent {
  sessionId: string;
  appId: string;
  requestId: string;
  action: 'snapshot' | 'setCapability' | 'setMethod' | 'setNetworkMode' | 'setAllowedHosts' | 'setBlockedHosts' | 'clearData' | 'clearActivity' | 'close';
  /** JSON object string. */
  payload: string;
  /** Always 'host': the request came from the trusted panel the native host draws, never from a mini-app process. */
  source: 'host';
}

export declare const NativeKitIsolatedBrowser: NativeKitIsolatedBrowserPlugin;

export interface NativeMiniAppPolicy {
  appId: string;
  integrity: string;
  enabled: boolean;
  capabilityDecisions: Record<string, 'allow' | 'ask' | 'block'>;
  methodDecisions: Record<string, 'allow' | 'ask' | 'block'>;
  requested: string[];
  /** Keyed policy keys the package declares (identity:, msg:, share:). */
  declared?: string[];
  /** Key-based shared-storage grants (sread:/swrite:) the user confirmed natively. */
  shareGrants?: string[];
  failClosed: boolean;
  source: 'native';
}

/** A broker call the native policy gate denied (it never reached host JS). */
export interface IsolatedBrowserPolicyDecisionEvent {
  sessionId: string;
  appId: string;
  method: string;
  capability: string;
  code: string;
  message: string;
}
