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

export const WEB_API_POLICY_ITEMS: readonly WebApiPolicyItem[] = Object.freeze([
  {
    capability: 'shareFiles', label: 'Share files', description: 'Share files the app made through the system share sheet (navigator.share with files)',
    methods: { 'share.files': { kind: 'entry', tier: 'userVisible', prompt: 'Share files from this app through the system share sheet' } },
  },
]);

/** Standard web APIs that are deliberately NOT shimmed (WEB_API_SHIM_SKIPPED), with the reason. */
export const WEB_API_SKIPPED: Readonly<Record<string, string>> = Object.freeze({
  PaymentRequest: 'Web Payments: no payment handler on Android WebView and no host payment backend; a fake sheet would mislead users.',
  'ServiceWorkerRegistration.pushManager': 'Real service-worker Push: mini apps have no service worker in the isolated renderer; push is offered as NativeKit.webPush events instead.',
  'navigator.hid': 'WebHID: Android exposes no HID host API to apps for arbitrary devices.',
  'navigator.gpu': 'WebGPU: needs GPU support inside WebView itself; it cannot be shimmed.',
  'navigator.usb': 'WebUSB: not offered; USB serial is exposed as NativeKit.serial only.',
  'navigator.serial': 'Web Serial: not faked; USB OTG serial is NativeKit.serial (CDC-ACM only).',
});
