import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
const src = readFileSync('tools/agent-html-src/74-oauth-providers.js','utf8');
const bridgeSrc = readFileSync('bridge/nativekit.ts','utf8');
const androidSrc = readFileSync('plugins/custom-native/android/src/main/java/dev/nativekit/custom/NativeKitCustomPlugin.java','utf8');
const iosSrc = readFileSync('plugins/custom-native/ios/Sources/NativeKitCustomPlugin/NativeKitCustomPlugin.swift','utf8');
describe('oauth one-tap ux',()=>{
  it('prefills genuinely public client ids',()=>{
    for(const id of ['9d1c250a-e61b-44d9-88ed-5944d1962f5e','app_EMoamEEZ73f0CkXaXp7hrann','681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j','Iv1.b507a08c87ecfe98','17e5f671-d194-4dfb-9706-5516cb48c098']) expect(src).toContain(id);
  });
  it('hides advanced fields collapsed for one-tap providers',()=>{
    expect(src).toContain("h('details'");
    expect(src).toContain('if(!p.oneTap)details.open=true');
    expect(src).toContain('if(p.oneTap)openBtn.click()');
    expect(src).toContain('if(p.oneTap)start.click()');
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
    expect(src).toContain('copy the full address from its address bar');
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
