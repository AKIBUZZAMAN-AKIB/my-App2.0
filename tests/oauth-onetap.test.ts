import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
const src = readFileSync('tools/agent-html-src/74-oauth-providers.js','utf8');
const bridgeSrc = readFileSync('bridge/nativekit.ts','utf8');
const androidSrc = readFileSync('plugins/custom-native/android/src/main/java/dev/nativekit/custom/NativeKitCustomPlugin.java','utf8');
const iosSrc = readFileSync('plugins/custom-native/ios/Sources/NativeKitCustomPlugin/NativeKitCustomPlugin.swift','utf8');
const serviceSrc = readFileSync('plugins/custom-native/android/src/main/java/dev/nativekit/custom/OAuthCallbackService.java','utf8');
const pluginManifest = readFileSync('plugins/custom-native/android/src/main/AndroidManifest.xml','utf8');
const authRs = readFileSync('plugins/native-agent/rust/native-agent-ffi/src/auth.rs','utf8');
describe('oauth one-tap ux',()=>{
  it('prefills genuinely public client ids',()=>{
    for(const id of ['9d1c250a-e61b-44d9-88ed-5944d1962f5e','app_EMoamEEZ73f0CkXaXp7hrann','681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j','Iv1.b507a08c87ecfe98','17e5f671-d194-4dfb-9706-5516cb48c098']) expect(src).toContain(id);
  });
  it('hides advanced fields collapsed for one-tap providers',()=>{
    expect(src).toContain("h('details'");
    expect(src).toContain('if(!p.oneTap)details.open=true');
    expect(src).toContain('if(p.oneTap&&!opts.add)openBtn.click()');
    expect(src).toContain('if(p.oneTap&&!opts.add)start.click()');
    // Add-account never auto-opens: the account name field comes first.
    expect(src).toContain('Name this account first, then tap Open browser');
    expect(src).toContain('provider-account-name');
  });
  it('aws registers dynamically, no client id to fill',()=>{
    expect(src).toContain('/client/register');
    expect(src).toContain("kind==='aws'");
  });
  it('tags exact provider and uses aws json device flow',()=>{
    expect(src).toContain('__provider:p.id');
    expect(src).toContain('clientId,clientSecret,startUrl');
    expect(src).toContain('grantType');
    expect(src).toContain('verificationUriComplete');
  });
  it('antigravity public secret and claude code param present',()=>{
    expect(src).toContain("'antigravity':'GOCSPX-");
    expect(src).toContain("q.code='true'");
    expect(src).toContain('pastedState');
  });
  it('accepts full redirect address for code paste',()=>{
    expect(src).toContain("u.searchParams.get('code')");
  });

  it('omniroute-follow providers are one-tap, client-id providers removed',()=>{
    for(const s of ['codebuddy','devin','qoder','ghe','zedhosted',"'omniroute'","e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",'native_app_public_key','__ghe_host','auth/cli/continue']) expect(src).toContain(s);
    for(const id of ['gitlab-duo','kilocode',"'trae',","'zed',"]) expect(src).not.toContain(id);
    expect(src).not.toContain('needs your own client id');
  });
  it('devin cli and qoder are honestly unsupported on mobile',()=>{
    expect(src).toContain('Unsupported on mobile: Devin CLI needs the local Devin binary');
    expect(src).toContain('Unsupported on mobile: Qoder chat needs its desktop WASM request signing');
    expect(src).toContain("oneTap:id!=='devin-cli'&&id!=='qoder'");
    expect(src).toContain('Chat is unverified on a real account');
  });
  it('opens sign-in in system browser, not WebView window.open (build-192 bug)',()=>{
    expect(bridgeSrc).toContain('openExternal');
    expect(bridgeSrc).toContain('NativeKitCustom.openUrl({ url })');
    expect(src.match(/await openBrowser\(/g)?.length).toBeGreaterThanOrEqual(6);
    const outsideHelper = src.split('function advanced')[1];
    expect(outsideHelper).not.toContain('window.open');
    expect(src).toContain('Browser did not open yet. Tap Open browser.');
    expect(src).toContain("'Open browser'");
  });
  it('captures localhost OAuth redirects in-app instead of ERR_CONNECTION_REFUSED (Antigravity build-193)',()=>{
    for(const redirect of ['http://localhost:51121/oauth-callback','http://localhost:8085/oauth2callback','http://localhost:1455/auth/callback','http://127.0.0.1:59653/callback','http://127.0.0.1:56121/callback']) expect(src).toContain(redirect);
    expect(src).toContain('loopbackRedirect(redirectUri)');
    expect(src).toContain('startCallbackListener(loop.port,loop.path,state)');
    expect(src).toContain('startCallbackListener(12345');
    expect(src.indexOf('callback=await startCallbackListener(loop.port')).toBeLessThan(src.indexOf('await openBrowser(u.toString(),s)'));
    expect(src).toContain('mine.wait()');
    expect(src).toContain('finishWith(result.url)');
    expect(src).toContain('paste the full localhost address');
    expect(src).toContain('older attempt');
    for(const native of [androidSrc,iosSrc]){
      expect(native).toContain('startOAuthCallback');
      expect(native).toContain('waitOAuthCallback');
      expect(native).toContain('cancelOAuthCallback');
      expect(native).toContain('127.0.0.1');
      expect(native).toContain('Sign-in complete');
      expect(native).toContain('Timed out waiting for the browser sign-in callback');
    }
    expect(androidSrc).toContain('new ServerSocket(port, 4, InetAddress.getByName("127.0.0.1"))');
    expect(iosSrc).toContain('NWListener');
    expect(bridgeSrc).toContain('NativeKitCustom.startOAuthCallback(options)');
  });
});

describe('oauth auto-capture does not spin forever (build-196 bug)',()=>{
  it('verifies listener with a real probe and keeps process unfrozen',()=>{
    expect(androidSrc).toContain('probeOAuthCallback(session)');
    expect(androidSrc).toContain('/__oauth_probe');
    expect(androidSrc).toContain('InetAddress.getByName("::1")');
    expect(androidSrc).toContain('startOAuthKeepAlive(timeout)');
    expect(androidSrc).toContain('getOAuthCallbackStatus');
    expect(serviceSrc).toContain('FOREGROUND_SERVICE_TYPE_SPECIAL_USE');
    expect(serviceSrc).toContain('cached-app freezer');
    expect(pluginManifest).toContain('OAuthCallbackService');
    expect(pluginManifest).toContain('FOREGROUND_SERVICE_SPECIAL_USE');
  });
  it('sheet shows paste fallback, countdown status, cancel and retry',()=>{
    expect(src).toContain('Paste fallback (always available)');
    expect(src).not.toContain("oauth-code-row',hidden:true},'Only if automatic");
    expect(src).toContain('watchCapture(mine,loop.port)');
    expect(src).toContain('Waiting for browser callback on localhost:');
    expect(src).toContain("'Cancel capture'");
    expect(src).toContain("'Retry sign-in'");
    expect(src).toContain('Automatic capture timed out after 3 minutes');
    expect(src).toContain('timeoutMs:180000');
    expect(bridgeSrc).toContain('NativeKitCustom.getOAuthCallbackStatus(options)');
    expect(iosSrc).toContain('getOAuthCallbackStatus');
  });
});

describe('oauth completion latency',()=>{
  it('token exchange cannot hang for minutes',()=>{
    expect(authRs.match(/connect_timeout\(std::time::Duration::from_secs\(10\)\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(authRs.match(/\.timeout\(std::time::Duration::from_secs\(20\)\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(src).toContain('Exchanging code for tokens');
    expect(src).toContain('gives up at 20s');
    expect(src).toContain('setInterval(tick,500)');
    expect(androidSrc).toContain('setTcpNoDelay(true)');
  });
});
