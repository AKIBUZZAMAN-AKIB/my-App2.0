/* OAuth providers, OmniRoute-style: tap Connect, browser sign-in opens,
   approve, done. Public client ids are prefilled only where the vendor's
   own CLI/docs publish them (a client id is not a secret; it ships inside
   every installed CLI). Client id / endpoints / redirect live under a
   collapsed Advanced section, never in the user's face. Every listed
   provider is one-tap like OmniRoute; providers that would need a
   user-supplied client id (GitLab Duo, Kilo, Trae, Zed IDE) are not listed. */
const OAuthProviders = (() => {
  // [id,name,kind,authorizeOrDevice,token,scope,clientId,redirect,note]
  const LIST = [
    ['gemini-cli','Google Gemini','pkce','https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token','https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile','681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com','http://localhost:8085/oauth2callback','Sign in with Google.'],
    ['antigravity','Antigravity','pkce','https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token','https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs','1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com','http://localhost:51121/oauth-callback','Sign in with Google.'],
    ['agy','Antigravity CLI','pkce','https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token','https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs','1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com','http://localhost:51121/oauth-callback','Sign in with Google.'],
    ['amazon-q','Amazon Q','aws','https://oidc.us-east-1.amazonaws.com/device_authorization','https://oidc.us-east-1.amazonaws.com/token','codewhisperer:completions codewhisperer:analysis','','','Sign in with AWS Builder ID. The app registers itself, nothing to fill in.'],
    ['kiro','Kiro AI','aws','https://oidc.us-east-1.amazonaws.com/device_authorization','https://oidc.us-east-1.amazonaws.com/token','codewhisperer:completions codewhisperer:analysis','','','Sign in with AWS Builder ID. Warning: Kiro terms prohibit third-party harness use; account risk is yours.'],
    ['claude-code','Claude Code','pkce','https://claude.ai/oauth/authorize','https://console.anthropic.com/v1/oauth/token','org:create_api_key user:profile user:inference','9d1c250a-e61b-44d9-88ed-5944d1962f5e','https://console.anthropic.com/oauth/code/callback','Sign in with your Claude account.'],
    ['cline','Cline','device','https://api.workos.com/user_management/authorize/device','https://api.workos.com/user_management/authenticate','','client_01K3A541FN8TA3EPPHTD2325AR','','Sign in with your Cline account.'],
    ['clinepass','ClinePass','device','https://api.workos.com/user_management/authorize/device','https://api.workos.com/user_management/authenticate','','client_01K3A541FN8TA3EPPHTD2325AR','','Sign in with your Cline account.'],
    ['codebuddy-cn','CodeBuddy CN','codebuddy','https://copilot.tencent.com/v2/plugin/auth/state?platform=CLI','https://copilot.tencent.com/v2/plugin/auth/token','','','','Sign in with your CodeBuddy account, same CLI device flow as OmniRoute. Nothing to fill in.'],
    ['codex','OpenAI Codex','pkce','https://auth.openai.com/oauth/authorize','https://auth.openai.com/oauth/token','openid profile email offline_access','app_EMoamEEZ73f0CkXaXp7hrann','http://localhost:1455/auth/callback','Sign in with your ChatGPT account.'],
    ['cursor','Cursor','cursor','https://cursor.com/loginDeepControl','https://api2.cursor.sh/auth/poll','','','','Sign in with your Cursor account.'],
    ['devin-cli','Devin CLI','devin','https://app.devin.ai/auth/cli/continue','https://api.devin.ai/auth/cli/token','','','http://127.0.0.1:59653/callback','Unsupported on mobile: Devin CLI needs the local Devin binary on a computer.'],
    ['devin-desktop','Devin Desktop','devin','https://app.devin.ai/auth/cli/continue','https://api.devin.ai/auth/cli/token','','','http://127.0.0.1:59653/callback','Sign in with your Devin account. Chat is unverified on a real account.'],
    ['github-copilot','GitHub Copilot','device','https://github.com/login/device/code','https://github.com/login/oauth/access_token','read:user','Iv1.b507a08c87ecfe98','','Sign in with GitHub. Copilot plan required.'],
    ['ghe-copilot','GitHub Enterprise Copilot','ghe','https://github.com/login/device/code','https://github.com/login/oauth/access_token','read:user','Iv1.b507a08c87ecfe98','','Only your company GitHub host is needed, same as OmniRoute. No client id to fill in.'],
    ['grok-build','Grok Build','device','https://auth.x.ai/oauth2/device/code','https://auth.x.ai/oauth2/token','openid profile email offline_access grok-cli:access api:access','b1a00492-073a-47ea-816f-4c329264a828','','Sign in with your xAI account.'],
    ['kimi-coding','Kimi Code','device','https://auth.kimi.com/api/oauth/device_authorization','https://auth.kimi.com/api/oauth/token','','17e5f671-d194-4dfb-9706-5516cb48c098','','Sign in with your Kimi account.'],
    ['muse-code','Muse Code','device','https://auth.meta.com/oidc/device/authorization/','https://auth.meta.com/oidc/device/token/','','1031625952748946','','Sign in with your Meta account.'],
    ['openference','Openference','device','https://openference.com/oauth/device','https://openference.com/oauth/token','openid profile email model:invoke offline_access','omniroute','','Sign in with your Openference account. Nothing to fill in.'],
    ['qoder','Qoder','qoder','https://qoder.com/device/selectAccounts','https://openapi.qoder.sh/api/v1/deviceToken/poll','','e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb','','Unsupported on mobile: Qoder chat needs its desktop WASM request signing (PAT flow).'],
    ['xai-oauth','xAI (Grok)','pkce','https://auth.x.ai/oauth2/authorize','https://auth.x.ai/oauth2/token','openid profile email offline_access grok-cli:access api:access','b1a00492-073a-47ea-816f-4c329264a828','http://127.0.0.1:56121/callback','Sign in with your xAI account.'],
    ['zed-hosted','Zed Hosted Models','zedhosted','https://zed.dev/native_app_signin','https://cloud.zed.dev','','','','Sign in with your Zed account, same native-app sign-in as OmniRoute. Nothing to fill in.'],
  ].map(([id,name,kind,auth,token,scope,client,redirect,note])=>({id,name,kind,auth,token,scope,client,redirect,note,
    // Honest mobile limits: listed with the plain reason, never chat-ready.
    unsupported:id==='devin-cli'?'Unsupported on mobile: Devin CLI needs the local Devin binary on a computer.'
      :id==='qoder'?'Unsupported on mobile: Qoder chat needs its desktop WASM request signing (PAT flow).':null,
    oneTap:id!=='devin-cli'&&id!=='qoder'}));
  // Installed-app client secret published in Google's own open-source
  // gemini-cli; Google treats desktop client secrets as non-confidential.
  const PUBLIC_SECRETS={'gemini-cli':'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','antigravity':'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','agy':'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'};
  const b64url=(buf)=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  async function pkce(){const v=b64url(crypto.getRandomValues(new Uint8Array(32)));const c=b64url(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v)));return{v,c};}
  const parse=(r)=>{try{return typeof r==='string'?JSON.parse(r):r;}catch{return{};}};
  let appRef=null;
  // Plain, honest note: Google's consent screen names the OAuth client,
  // and this connection uses the Antigravity client identity (its public
  // client id + localhost redirect). That name/warning cannot be renamed
  // to this app; pretending otherwise would mislead the user.
  const ANTIGRAVITY_NOTE='Google may show “Antigravity” — and possibly a warning — on the sign-in screen. '
    +'That is because this sign-in uses the Antigravity client identity; the name cannot be changed to this app. '
    +'Continue only if you accept signing in under that name.';
  const isAntigravity=(p)=>p.id==='antigravity'||p.id==='agy';
  const labelOf=(s,opts)=>((s&&s.name&&s.name.value.trim())||(opts&&opts.label)||'');
  // Open sign-in in the SYSTEM browser. window.open is silently swallowed
  // by the Capacitor WebView (build-192 bug: sheet said "Browser opened"
  // and asked for a code, but nothing opened). Native path first, popup
  // only as web-preview fallback; resolves true only if it really opened.
  async function openBrowser(url,s){
    try{
      const kit=(typeof window!=='undefined'&&(window.NativeKit||window.nativeKit?.()))||null;
      if(kit?.browser?.openExternal){await kit.browser.openExternal(url);return true;}
      const plug=window.Capacitor?.Plugins?.NativeKitCustom;
      if(plug?.openUrl){await plug.openUrl({url});return true;}
    }catch(e){ if(s)s.err.textContent='Could not open the browser: '+redactSecrets(e?.message||String(e),160)+' Tap Open browser to try again.'; return false; }
    const opened=window.open(url,'_blank','noopener');
    if(!opened){if(s)s.err.textContent='The browser did not open. Tap Open browser to try again.';return false;}
    return true;
  }

  // Desktop/CLI OAuth clients redirect to http://localhost:<port>/... .
  // Nothing listens there on a phone, so the browser showed
  // ERR_CONNECTION_REFUSED (Antigravity build-193) and stranded the code
  // in the address bar. Bind that loopback port in the app BEFORE opening
  // the browser and capture the code automatically; paste stays as fallback.
  function loopbackRedirect(value){
    try{const u=new URL(value);
      if(u.protocol==='http:'&&(u.hostname==='localhost'||u.hostname==='127.0.0.1')&&u.port)
        return{port:Number(u.port),path:u.pathname||'/'};
    }catch(e){}
    return null;
  }
  async function startCallbackListener(port,path,state){
    const kit=(typeof window!=='undefined'&&(window.NativeKit||window.nativeKit?.()))||null;
    const api=kit?.browser?.startOAuthCallback?kit.browser:window.Capacitor?.Plugins?.NativeKitCustom;
    if(!api?.startOAuthCallback||!api?.waitOAuthCallback)return null;
    const started=await api.startOAuthCallback({port,path,state:state||'',timeoutMs:180000});
    if(!started?.sessionId)return null;
    return{sessionId:started.sessionId,probeOk:started.probeOk!==false,keepAlive:!!started.keepAlive,
      wait:()=>api.waitOAuthCallback({sessionId:started.sessionId}),
      status:async()=>{try{return await api.getOAuthCallbackStatus?.({sessionId:started.sessionId});}catch(e){return null;}},
      cancel:()=>{try{api.cancelOAuthCallback?.({sessionId:started.sessionId});}catch(e){}}};
  }
  function advanced(p){
    const client=h('input',{class:'input',type:'text',value:p.client||'',placeholder:'OAuth client ID','aria-label':'OAuth client ID',autocomplete:'off'});
    const auth=h('input',{class:'input',type:'text',value:p.auth,'aria-label':'Authorize or device endpoint',autocomplete:'off'});
    const token=h('input',{class:'input',type:'text',value:p.token,'aria-label':'Token endpoint',autocomplete:'off'});
    const redirect=h('input',{class:'input',type:'text',value:p.redirect||'myapp://oauth/callback','aria-label':'Redirect URI',autocomplete:'off'});
    const details=h('details',{class:'oauth-advanced'},
      h('summary',{},'Advanced (only if sign-in fails)'),
      h('label',{class:'field-label'},'Client ID',client),
      h('label',{class:'field-label'},p.kind==='device'||p.kind==='aws'?'Device endpoint':'Authorize endpoint',auth),
      h('label',{class:'field-label'},'Token endpoint',token),
      p.kind==='pkce'?h('label',{class:'field-label'},'Redirect URI',redirect):null);
    if(!p.oneTap)details.open=true;
    return{client,auth,token,redirect,details};
  }
  function shell(p,extra,opts){
    opts=opts||{};
    // Account name BEFORE the browser opens: prefilled "Account N",
    // editable, and the saved account label is exactly this text.
    const name=h('input',{class:'input provider-account-name',type:'text',
      value:opts.label||(opts.add?'Account 1':''),maxlength:'80',autocomplete:'off',
      'aria-label':'Account name',placeholder:opts.add?'Account name':'Keep current account name'});
    let nameTouched=!!opts.label;
    name.addEventListener('input',()=>{nameTouched=true;});
    if(!opts.label&&typeof MultiAccounts!=='undefined'){
      // Add-account (or the very first account) gets "Account N";
      // a reconnect leaves the field empty so the existing name is kept.
      MultiAccounts.cmd('list',p.id).then((out)=>{
        const count=(out.accounts||[]).length;
        if(!nameTouched&&name.isConnected&&(opts.add||count===0))
          name.value=MultiAccounts.nextLabel(count);
      }).catch(()=>{});
    }
    const status=h('p',{class:'oauth-status',role:'status'},
      opts.add?'Name this account first, then tap Open browser. Sign in with the new account there; this screen finishes by itself.'
        :'Tap Open browser. A sign-in page opens; approve there and come back.');
    const err=h('p',{class:'field-hint',role:'alert'});
    const f=advanced(p);
    const body=h('div',{class:'vault-form oauth-connect-form'},
      h('label',{class:'field-label'},'Account name',name),
      h('p',{class:'field-hint'},opts.add||opts.label
        ?'The saved account uses this name. Rename it any time under Accounts.'
        :'Leave empty to keep the current account name, or type a new name for this sign-in.'),
      isAntigravity(p)?h('p',{class:'settings-note oauth-antigravity-note','data-type':'info'},ANTIGRAVITY_NOTE):null,
      status,...(extra||[]),f.details,err);
    return{f,status,err,body,name,dialog:null};
  }
  function done(p,s,opts){
    const label=labelOf(s,opts);
    s.status.textContent=`✓ ${p.name} connected${label?` as “${label}”`:''}. Returning…`;
    s.err.textContent='Token is stored in the engine key store, never shown here. '
      +'If the browser tab is still open, you can close it — sign-in is already captured.';
    // Fresh accounts/models everywhere: picker + Settings repaint.
    if(typeof MultiAccounts!=='undefined')MultiAccounts.announce(p.id,'connect');
    else{try{window.__routing?.invalidate?.(p.id);}catch(e){}}
    if(opts&&opts.onSaved)opts.onSaved();
    setTimeout(()=>{if(s.dialog)s.dialog.close();},1100);
  }
  function connectPkce(p,opts){opts=opts||{};
    const code=h('input',{class:'input',type:'text',placeholder:'Paste the code, or the full address from the browser','aria-label':'Authorization code',autocomplete:'off'});
    // Paste fallback is visible from the start, never hidden behind a
    // spinner: if automatic capture stalls the user can always finish by
    // pasting the full localhost address from the browser address bar.
    const codeRow=h('label',{class:'field-label oauth-code-row'},'Paste fallback (always available): paste the code, or the full browser address',code);
    const captureLog=h('p',{class:'field-hint oauth-capture-log',role:'status'},'');
    const s=shell(p,[codeRow,captureLog],opts);
    let verifier='',state='',callback=null,finishing=false,opening=false,captureTimer=null;
    function stopCaptureTimer(){if(captureTimer){clearInterval(captureTimer);captureTimer=null;}}
    function watchCapture(mine,port){
      stopCaptureTimer();
      const startedAt=Date.now();
      const tick=async()=>{
        if(callback!==mine||finishing){stopCaptureTimer();return;}
        const left=Math.max(0,180-Math.floor((Date.now()-startedAt)/1000));
        let detail='';
        const st=mine.status?await mine.status():null;
        if(st?.lastEvent)detail=' — '+st.lastEvent;
        if(left<=0){stopCaptureTimer();captureLog.textContent='Automatic capture timed out after 3 minutes'+detail+'. Paste the full localhost address above and tap Finish, or tap Retry sign-in.';return;}
        captureLog.textContent=`Waiting for browser callback on localhost:${port}… ${left}s left${detail}. If the browser page keeps loading, return here and paste its full address above.`;
      };
      tick();captureTimer=setInterval(tick,500);
    }
    async function finishWith(rawValue){
      if(finishing)return;
      let raw=String(rawValue||'').trim(),pastedState='';
      try{const u=new URL(raw);pastedState=u.searchParams.get('state')||'';raw=u.searchParams.get('code')||raw;}catch(e){}
      if(raw.includes('#')){const parts=raw.split('#');raw=parts[0];pastedState=pastedState||parts.slice(1).join('#');}
      if(!verifier||!raw){s.err.textContent='Tap Open browser first, sign in, then paste the code.';return;}
      if(pastedState&&state&&pastedState!==state){s.err.textContent='That sign-in address belongs to an older attempt. Tap Open browser and sign in again.';return;}
      finishing=true;stopCaptureTimer();
      if(callback){callback.cancel();callback=null;}
      const exchangeStarted=Date.now();
      s.status.textContent='Code captured. Exchanging it for tokens…';
      const exchangeTimer=setInterval(()=>{
        s.status.textContent=`Exchanging code for tokens… ${Math.floor((Date.now()-exchangeStarted)/1000)}s (gives up at 20s)`;
      },1000);
      const payload=p.kind==='devin'?{code:raw,code_verifier:verifier,__provider:p.id,__add_account:!!opts.add,__account_label:labelOf(s,opts)}:{grant_type:'authorization_code',code:raw,client_id:s.f.client.value.trim(),redirect_uri:s.f.redirect.value.trim(),code_verifier:verifier,state:pastedState||state,__provider:p.id,__add_account:!!opts.add,__account_label:labelOf(s,opts)};
      if(PUBLIC_SECRETS[p.id])payload.client_secret=PUBLIC_SECRETS[p.id];
      try{const r=parse(await bridge.exchangeOAuthCode(s.f.token.value.trim(),JSON.stringify(payload),p.kind==='devin'?'application/json':'application/x-www-form-urlencoded'));
        if(r.success){code.value='';done(p,s,opts);}
        else{s.status.textContent='Sign-in did not finish.';s.err.textContent=`Sign-in exchange failed (status ${r.status||'?'}${r.error?': '+r.error:''}). The code may have expired; tap Open browser and try again.`;}
      }catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
      finally{clearInterval(exchangeTimer);finishing=false;}
    }
    const openBtn=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      if(opening||finishing)return;opening=true;openBtn.disabled=true;
      try{
      if(callback){callback.cancel();callback=null;}
      stopCaptureTimer();captureLog.textContent='';
      const{v,c}=await pkce();verifier=v;state=b64url(crypto.getRandomValues(new Uint8Array(16)));
      const redirectUri=s.f.redirect.value.trim();
      const u=new URL(s.f.auth.value.trim());
      const q=p.kind==='devin'?{response_type:'code',redirect_uri:redirectUri,state,code_challenge:c,code_challenge_method:'S256',prompt:'select_account'}:{response_type:'code',client_id:s.f.client.value.trim(),redirect_uri:redirectUri,scope:p.scope,state,code_challenge:c,code_challenge_method:'S256'};
      if(p.id==='gemini-cli'||p.id.startsWith('antigravity')||p.id==='agy'){q.access_type='offline';q.prompt='consent';}
      if(p.id==='claude-code'){q.code='true';}
      if(p.id==='xai-oauth'){q.referrer='grok-build';}
      if(p.id==='codex'){q.id_token_add_organizations='true';q.codex_cli_simplified_flow='true';q.originator='codex_cli_rs';}
      u.search=new URLSearchParams(q);
      const loop=loopbackRedirect(redirectUri);
      let listenerError='';
      if(loop){
        s.status.textContent='Preparing automatic sign-in capture…';
        try{callback=await startCallbackListener(loop.port,loop.path,state);}
        catch(e){listenerError=redactSecrets(e?.message||String(e),160);}
      }
      s.status.textContent='Opening browser sign-in…';
      if(!await openBrowser(u.toString(),s)){
        if(callback){callback.cancel();callback=null;}
        s.status.textContent='Browser did not open yet. Tap Open browser.';return;
      }
      if(callback){
        const mine=callback;
        s.status.textContent=mine.probeOk
          ?'Browser opened. Listener verified before opening. Sign in and approve there — this screen finishes by itself.'
          :'Browser opened, but automatic capture could not verify itself. Sign in, then paste the full localhost address below and tap Finish.';
        s.err.textContent='';
        watchCapture(mine,loop.port);
        mine.wait().then(async(result)=>{
          if(callback!==mine||finishing)return;
          callback=null;stopCaptureTimer();
          if(result?.error){s.err.textContent=`Sign-in was not approved (${result.error}). Tap Open browser to try again.`;return;}
          if(result?.url){code.value=result.url;await finishWith(result.url);}
        }).catch((e)=>{
          if(callback!==mine||finishing)return;
          callback=null;stopCaptureTimer();
          s.status.textContent='Automatic capture stopped ('+redactSecrets(e?.message||String(e),140)+'). Paste the full localhost address from the browser address bar above and tap Finish, or tap Retry sign-in.';
          captureLog.textContent='';
        });
      }else{
        s.status.textContent=loop
          ?'Browser opened. Sign in and approve there. If the browser then shows a localhost page that cannot load, copy the full address from its address bar, paste it below, and tap Finish.'
          :'Browser opened. Sign in and approve there, then paste the code (or the full browser address) below and tap Finish.';
        s.err.textContent=listenerError?('Automatic capture unavailable: '+listenerError):'';
      }
      }catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
      finally{opening=false;openBtn.disabled=false;openBtn.textContent='Retry sign-in';}
    }},'Open browser');
    const finish=h('button',{type:'button',class:'btn btn-default',onclick:()=>finishWith(code.value)},'Finish');
    const cancel=h('button',{type:'button',class:'btn btn-default',onclick:()=>{
      stopCaptureTimer();
      if(callback){callback.cancel();callback=null;}
      captureLog.textContent='';
      s.status.textContent='Automatic capture cancelled. Tap Retry sign-in to start again, or paste the full browser address above and tap Finish.';
    }},'Cancel capture');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[openBtn,cancel,finish]});
    if(p.oneTap&&!opts.add)openBtn.click();
  }
  async function deviceFlow(p,s,clientId,clientSecret,extraStart,opts){opts=opts||{};
    const aws=p.kind==='aws';
    const startBody=aws?{clientId,clientSecret,startUrl:(extraStart||{}).startUrl,__provider:p.id}
      :{client_id:clientId,...(p.scope?{scope:p.scope}:{}),...(extraStart||{}),__provider:p.id};
    if(!aws&&clientSecret)startBody.client_secret=clientSecret;
    const d=parse(await bridge.exchangeOAuthCode(s.f.auth.value.trim(),JSON.stringify(startBody),aws?'application/json':'application/x-www-form-urlencoded'));
    const userCode=d.user_code||d.userCode,verify=d.verification_uri_complete||d.verificationUriComplete||d.verification_uri||d.verificationUri||d.verificationUrl,deviceCode=d.device_code||d.deviceCode;
    if(!deviceCode||!verify){s.err.textContent=`Could not start sign-in (status ${d.status||'?'}${d.error?': '+d.error:''}).`;return;}
    if(!await openBrowser(verify,s)){s.status.textContent=`Browser did not open. Open this address yourself and enter code ${userCode}: ${verify}`;return;}
    s.status.textContent=`Browser opened. If asked, enter this code: ${userCode}. Approve there; this screen finishes by itself.`;
    const interval=Math.max(2,(d.interval||5))*1000;let tries=0;
    const poll=async()=>{tries++;
      try{const body={grant_type:'urn:ietf:params:oauth:grant-type:device_code',device_code:deviceCode,client_id:clientId,__provider:p.id,__add_account:!!opts.add,__account_label:labelOf(s,opts),...Object.fromEntries(Object.entries(extraStart||{}).filter(([k])=>k.startsWith('__')))};
        if(clientSecret)body.client_secret=clientSecret;
        const r=parse(await bridge.exchangeOAuthCode(s.f.token.value.trim(),JSON.stringify(body),'application/x-www-form-urlencoded'));
        if(r.success){done(p,s,opts);return;}
        if(r.error==='authorization_pending'||r.error==='slow_down'||r.error==='AuthorizationPendingException'||r.status===400&&aws){if(tries<120)setTimeout(poll,interval+(r.error==='slow_down'?5000:0));return;}
        s.err.textContent=`Sign-in stopped: ${r.error||('status '+(r.status||'?'))}. Tap Open browser to try again.`;
      }catch(e){if(tries<120)setTimeout(poll,interval);else s.err.textContent=redactSecrets(e?.message||String(e),200);}
    };
    setTimeout(poll,interval);
  }
  function connectDevice(p,opts){opts=opts||{};
    const s=shell(p,null,opts);
    const start=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      s.status.textContent='Opening browser sign-in…';s.err.textContent='';
      try{await deviceFlow(p,s,s.f.client.value.trim(),null,null,opts);}
      catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Open browser');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[start]});
    if(p.oneTap&&!opts.add)start.click();
  }
  function connectAws(p,opts){opts=opts||{};
    const s=shell(p,null,opts);
    const start=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      s.status.textContent='Registering this app with AWS, then opening sign-in…';s.err.textContent='';
      try{
        // AWS SSO OIDC dynamic client registration, same as Kiro/Amazon Q
        // CLIs: no client id to fill in, AWS issues one on the spot.
        const reg=parse(await bridge.exchangeOAuthCode('https://oidc.us-east-1.amazonaws.com/client/register',JSON.stringify({
          clientName:'MyApp',clientType:'public',
          scopes:['codewhisperer:completions','codewhisperer:analysis','codewhisperer:conversations'],
          grantTypes:['urn:ietf:params:oauth:grant-type:device_code','refresh_token'],
        }),'application/json'));
        const cid=reg.clientId||reg.client_id,csec=reg.clientSecret||reg.client_secret;
        if(!cid){s.err.textContent=`AWS registration failed (status ${reg.status||'?'}${reg.error?': '+reg.error:''}).`;return;}
        await deviceFlow(p,s,cid,csec,{startUrl:'https://view.awsapps.com/start'},opts);
      }catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Open browser');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[start]});
    if(!opts.add)start.click();
  }
  function connectCursor(p,opts){opts=opts||{};
    const s=shell(p,null,opts);
    const start=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      const{v,c}=await pkce();const uuid=crypto.randomUUID?crypto.randomUUID():b64url(crypto.getRandomValues(new Uint8Array(16)));
      const u=new URL(s.f.auth.value.trim());u.search=new URLSearchParams({challenge:c,uuid,mode:'login',redirectTarget:'cli'});
      if(!await openBrowser(u.toString(),s)){s.status.textContent='Browser did not open yet. Tap Open browser.';return;}
      s.status.textContent='Browser opened. Sign in to Cursor there; this screen finishes by itself.';
      let tries=0;const poll=async()=>{tries++;
        try{const r=await fetch(`${s.f.token.value.trim()}?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(v)}`);
          if(r.ok){const data=await r.json().catch(()=>({}));
            if(data.accessToken||data.access_token){await bridge.exchangeOAuthCode('https://api2.cursor.sh/oauth/token',JSON.stringify({__provider:'cursor',__persist:data,__add_account:!!opts.add,__account_label:labelOf(s,opts)}),'application/json');done(p,s,opts);return;}}
          if(tries<60)setTimeout(poll,3000);else s.err.textContent='Timed out waiting for Cursor sign-in. Tap Open browser to try again.';
        }catch(e){if(tries<60)setTimeout(poll,3000);else s.err.textContent=redactSecrets(e?.message||String(e),200);}
      };setTimeout(poll,3000);
    }},'Open browser');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[start]});
    if(!opts.add)start.click();
  }

  async function pollToken(p,s,url,opts){opts=opts||{};let tries=0;
    const poll=async()=>{tries++;
      try{const r=parse(await bridge.exchangeOAuthCode(url,JSON.stringify({__method:'GET',__provider:p.id,__add_account:!!opts.add,__account_label:labelOf(s,opts)}),'application/json'));
        if(r.success&&r.has_token){done(p,s,opts);return;}
        if(tries<180)setTimeout(poll,1000);else s.err.textContent='Timed out waiting for sign-in. Tap Open browser to try again.';
      }catch(e){if(tries<180)setTimeout(poll,1000);else s.err.textContent=redactSecrets(e?.message||String(e),200);}
    };setTimeout(poll,1000);
  }
  function connectCodeBuddy(p,opts){opts=opts||{};
    const s=shell(p,null,opts);
    const start=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      s.status.textContent='Opening browser sign-in…';s.err.textContent='';
      try{const d=parse(await bridge.exchangeOAuthCode(s.f.auth.value.trim(),JSON.stringify({__provider:p.id}),'application/json'));
        const url=d.authUrl||d.auth_url;
        if(!d.state||!url){s.err.textContent=`Could not start sign-in (status ${d.status||'?'}${d.error?': '+d.error:''}).`;return;}
        if(!await openBrowser(url,s)){s.status.textContent='Browser did not open yet. Tap Open browser.';return;}
        s.status.textContent='Browser opened. Sign in to CodeBuddy there; this screen finishes by itself.';
        pollToken(p,s,`${s.f.token.value.trim()}?state=${encodeURIComponent(d.state)}`,opts);
      }catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Open browser');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[start]});
    if(!opts.add)start.click();
  }
  function connectQoder(p,opts){opts=opts||{};
    const s=shell(p,null,opts);
    const start=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      s.status.textContent='Opening browser sign-in…';s.err.textContent='';
      try{const{v,c}=await pkce();const nonce=crypto.randomUUID(),machine=crypto.randomUUID();
        const u=new URL(s.f.auth.value.trim());
        u.search=new URLSearchParams({challenge:c,challenge_method:'S256',machine_id:machine,nonce,client_id:p.client});
        if(!await openBrowser(u.toString(),s)){s.status.textContent='Browser did not open yet. Tap Open browser.';return;}
        s.status.textContent='Browser opened. Sign in to Qoder there; this screen finishes by itself.';
        pollToken(p,s,`${s.f.token.value.trim()}?nonce=${encodeURIComponent(nonce)}&verifier=${encodeURIComponent(v)}&challenge_method=S256`,opts);
      }catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Open browser');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[start]});
    if(!opts.add)start.click();
  }
  function connectGhe(p,opts){opts=opts||{};
    const host=h('input',{class:'input',type:'text',placeholder:'yourcompany.ghe.com','aria-label':'GitHub Enterprise host',autocomplete:'off'});
    const s=shell(p,[h('label',{class:'field-label'},'Company GitHub host',host)],opts);
    const start=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      const raw=host.value.trim().replace(/^https?:\/\//,'').replace(/\/.*$/,'');
      if(!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(raw)){s.err.textContent='Enter your company GitHub host, for example yourcompany.ghe.com.';return;}
      s.f.auth.value=`https://${raw}/login/device/code`;
      s.f.token.value=`https://${raw}/login/oauth/access_token`;
      s.status.textContent='Opening browser sign-in…';s.err.textContent='';
      try{await deviceFlow(p,s,p.client,null,{__ghe_host:raw},opts);}
      catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Open browser');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[start]});
  }
  function connectZedHosted(p,opts){opts=opts||{};
    const cb=h('input',{class:'input',type:'text',placeholder:'Paste the full 127.0.0.1 address from the browser','aria-label':'Zed callback address',autocomplete:'off'});
    const cbRow=h('label',{class:'field-label oauth-code-row',hidden:true},'Step 2: after sign-in, paste the full address the browser lands on',cb);
    const s=shell(p,[cbRow],opts);let priv=null,callback=null,finishing=false;
    const start=h('button',{type:'button',class:'btn btn-primary',onclick:async()=>{
      s.err.textContent='';
      if(callback){callback.cancel();callback=null;}
      try{const kp=await crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['encrypt','decrypt']);
        priv=kp.privateKey;
        const spki=await crypto.subtle.exportKey('spki',kp.publicKey);
        const pub=btoa(String.fromCharCode(...new Uint8Array(spki)));
        const u=new URL(s.f.auth.value.trim());
        u.search=new URLSearchParams({native_app_port:'12345',native_app_public_key:pub});
        try{callback=await startCallbackListener(12345,'/','');}catch(e){callback=null;}
        if(!await openBrowser(u.toString(),s)){if(callback){callback.cancel();callback=null;}s.status.textContent='Browser did not open yet. Tap Open browser.';return;}
        cbRow.hidden=false;
        s.status.textContent=callback
          ?'Browser opened. Sign in to Zed there — this screen finishes by itself. If the browser cannot load the final page, copy its full address and paste it below.'
          :'Browser opened. Sign in to Zed there, then paste the full address it lands on below and tap Finish.';
        if(callback){const mine=callback;mine.wait().then(async(result)=>{if(callback!==mine||finishing)return;callback=null;if(result?.url){cb.value=result.url;await finishZed();}}).catch(()=>{if(callback===mine)callback=null;});}
      }catch(e){s.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Open browser');
    async function finishZed(){
      if(finishing)return;finishing=true;
      if(callback){callback.cancel();callback=null;}
      try{const u=new URL(cb.value.trim());
        const enc=u.searchParams.get('access_token'),uid=u.searchParams.get('user_id')||'';
        if(!priv||!enc){s.err.textContent='Tap Open browser first, sign in, then paste the full address.';return;}
        const bytes=Uint8Array.from(atob(enc.replace(/-/g,'+').replace(/_/g,'/')),ch=>ch.charCodeAt(0));
        const plain=new TextDecoder().decode(await crypto.subtle.decrypt({name:'RSA-OAEP'},priv,bytes));
        await bridge.exchangeOAuthCode('https://cloud.zed.dev/oauth/token',JSON.stringify({__provider:p.id,__persist:{access_token:plain,user_id:uid},__add_account:!!opts.add,__account_label:labelOf(s,opts)}),'application/json');
        cb.value='';done(p,s,opts);
      }catch(e){s.err.textContent='Could not read that address. Copy the full address after Zed sign-in and try again.';}
      finally{finishing=false;}
    }
    const finish=h('button',{type:'button',class:'btn btn-default',onclick:()=>finishZed()},'Finish');
    s.dialog=openDialog({title:`${opts.add?'Add account — ':'Connect '}${p.name}`,description:p.note,size:'sm',body:s.body,footer:[start,finish]});
    if(!opts.add)start.click();
  }
  function connect(p,opts){
    if(p.unsupported){openDialog({title:p.name,description:p.unsupported,size:'sm',
      body:h('p',{class:'field-hint'},'It is not offered for chat or routing on this phone.'),
      footer:[]});return;}
    if(p.kind==='device')connectDevice(p,opts);
    else if(p.kind==='aws')connectAws(p,opts);
    else if(p.kind==='cursor')connectCursor(p,opts);
    else if(p.kind==='codebuddy')connectCodeBuddy(p,opts);
    else if(p.kind==='qoder')connectQoder(p,opts);
    else if(p.kind==='ghe')connectGhe(p,opts);
    else if(p.kind==='zedhosted')connectZedHosted(p,opts);
    else connectPkce(p,opts);
  }
  function accounts(p){
    if(appRef?.openSettings){appRef.openSettings('providers',p.id);return;}
    MultiAccounts.open(p.id,p.name,(label)=>connect(p,{add:true,label}));
  }
  async function paintConnected(listEl){
    for(const p of LIST){
      try{const st=parse(await bridge.getAuthStatus(p.id));
        if(st.hasKey||st.has_key){
          const row=listEl.querySelector(`[data-oauth-id="${p.id}"] .vault-row-sub`);
          if(row)row.textContent='✓ Connected. '+p.note;
          const btns=listEl.querySelectorAll(`[data-oauth-id="${p.id}"] button`);if(btns[1])btns[1].textContent='Reconnect';
        }
      }catch(e){}
    }
  }
  function open(){
    // Single home: Settings > Providers (brand-grouped, all methods).
    if(appRef?.openSettings){appRef.openSettings('providers');return;}
    const list=h('ul',{class:'vault-list'},...LIST.map(p=>h('li',{class:'vault-row','data-oauth-id':p.id},
      h('div',{class:'vault-row-text'},h('p',{class:'vault-row-name'},p.name),h('p',{class:'vault-row-sub'},p.note)),
      h('div',{class:'vault-row-actions'},h('button',{type:'button',class:'btn btn-default btn-sm',onclick:()=>accounts(p)},'Accounts'),h('button',{type:'button',class:'btn btn-default btn-sm',onclick:()=>connect(p)},'Connect')))));
    const body=h('div',{class:'vault-screen'},
      h('p',{class:'field-hint'},'OAuth providers live in Settings > Providers, grouped by brand with every other method.'),
      list);
    openDialog({title:'OAuth providers',description:'Sign in with a provider account instead of pasting an API key.',body,size:'lg',align:'top'});
    paintConnected(list);
  }
  function installRoutedModel(){
    const paint=()=>{
      for(const btn of doc.querySelectorAll('[data-slot="model-selector-trigger"]')){
        if(btn.parentElement?.querySelector('.routed-model-chip'))continue;
        const chip=h('span',{class:'routed-model-chip field-hint','data-slot':'routed-model',role:'status','aria-live':'polite',title:'Model the last request actually went to'},'');
        btn.after(chip);
      }
    };
    paint();new MutationObserver(paint).observe(doc.body,{childList:true,subtree:true});
    // Full routed label stays in the DOM; CSS alone may ellipsis it, and
    // title/aria always carry the untruncated text. '' clears the chip
    // (selection changed, nothing has routed through the new pick yet).
    window.__setRoutedModel=(model)=>{for(const chip of doc.querySelectorAll('.routed-model-chip')){
      chip.textContent=model?('→ '+model):'';
      chip.title=model?('Model the last request actually went to: '+model):'Model the last request actually went to';
      if(model)chip.setAttribute('aria-label','Last request went to '+model);else chip.removeAttribute('aria-label');
    }};
  }
  function install(app){
    appRef=app;
    try{installRoutedModel();}catch(e){}
    for(const footer of doc.querySelectorAll('.sidebar-footer')){
      if(footer.querySelector('.oauth-open'))continue;
      const btn=h('button',{type:'button',class:'btn btn-ghost btn-sm oauth-open',onclick:()=>{app.setMobileSidebar?.(false);open();}},'OAuth');
      footer.appendChild(btn);
    }
  }
  const api={install,open,LIST,connect,accounts,ANTIGRAVITY_NOTE,isAntigravity};
  if(typeof window!=='undefined')window.__oauthProviders=api;
  return api;
})();
