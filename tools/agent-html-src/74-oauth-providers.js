/* OAuth providers: real sign-in only (browser PKCE / device code / Cursor
   deep-control poll). No cookie or token paste anywhere. Public client ids
   are prefilled only where the vendor's own CLI/docs publish them; every
   field stays editable so a wrong endpoint can be corrected, not faked. */
const OAuthProviders = (() => {
  // [id,name,kind,authorizeOrDevice,token,scope,clientId,note]
  const LIST = [
    ['gemini-cli','Google Gemini (OAuth)','pkce','https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token','https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email','', 'Google sign-in with your own Google Cloud OAuth client.'],
    ['antigravity','Antigravity','pkce','https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token','https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs','1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com','Google sign-in, Antigravity public desktop client. Redirect http://localhost:51121/oauth-callback works best.'],
    ['agy','Antigravity CLI','pkce','https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token','https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs','1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com','Same Google sign-in as Antigravity.'],
    ['amazon-q','Amazon Q','device','https://oidc.us-east-1.amazonaws.com/device_authorization','https://oidc.us-east-1.amazonaws.com/token','codewhisperer:completions codewhisperer:analysis','', 'AWS Builder ID device sign-in; register a client first, paste its client id here.'],
    ['kiro','Kiro AI','device','https://oidc.us-east-1.amazonaws.com/device_authorization','https://oidc.us-east-1.amazonaws.com/token','codewhisperer:completions codewhisperer:analysis','', 'AWS Builder ID device sign-in. Warning: Kiro terms prohibit third-party harness use; account risk is yours.'],
    ['claude-code','Claude Code','pkce','https://claude.ai/oauth/authorize','https://console.anthropic.com/v1/oauth/token','org:create_api_key user:profile user:inference','', 'Anthropic OAuth PKCE; your own client id.'],
    ['cline','Cline','device','https://api.workos.com/user_management/authorize/device','https://api.workos.com/user_management/authenticate','','client_01K3A541FN8TA3EPPHTD2325AR','Cline account device sign-in via WorkOS (public client from Cline repo).'],
    ['clinepass','ClinePass','device','https://api.workos.com/user_management/authorize/device','https://api.workos.com/user_management/authenticate','','client_01K3A541FN8TA3EPPHTD2325AR','Same Cline WorkOS device sign-in; ClinePass plan unlocks its models.'],
    ['codebuddy-cn','CodeBuddy CN','pkce','https://copilot.tencent.com/login','https://copilot.tencent.com/oauth/token','','', 'Browser sign-in; endpoints unverified, edit if Tencent changed them.'],
    ['codex','OpenAI Codex','pkce','https://auth.openai.com/oauth/authorize','https://auth.openai.com/oauth/token','openid profile email offline_access','', 'OpenAI OAuth PKCE; your own client id.'],
    ['cursor','Cursor','cursor','https://cursor.com/loginDeepControl','https://api2.cursor.sh/auth/poll','','', 'Cursor browser sign-in (deep-control PKCE), app polls for tokens.'],
    ['devin-cli','Devin CLI','pkce','https://app.devin.ai/auth/login','https://api.devin.ai/oauth/token','','', 'Browser sign-in; endpoints unverified, edit if Devin changed them.'],
    ['devin-desktop','Devin Desktop','pkce','https://app.devin.ai/auth/login','https://api.devin.ai/oauth/token','','', 'Browser sign-in; endpoints unverified, edit if Devin changed them.'],
    ['github-copilot','GitHub Copilot','device','https://github.com/login/device/code','https://github.com/login/oauth/access_token','read:user','', 'GitHub device sign-in with your own GitHub OAuth app; Copilot plan required.'],
    ['ghe-copilot','GitHub Enterprise Copilot','device','https://github.com/login/device/code','https://github.com/login/oauth/access_token','read:user','', 'Edit both URLs to your enterprise host, then device sign-in.'],
    ['gitlab-duo','GitLab Duo','pkce','https://gitlab.com/oauth/authorize','https://gitlab.com/oauth/token','ai_features read_user','', 'Register your own GitLab OAuth application first.'],
    ['grok-build','Grok Build','device','https://auth.x.ai/oauth2/device/code','https://auth.x.ai/oauth2/token','openid profile email offline_access grok-cli:access api:access','b1a00492-073a-47ea-816f-4c329264a828','xAI device sign-in, public Grok CLI client.'],
    ['kilocode','Kilo Code','pkce','https://uts.kiloapps.io/authorize','https://uts.kiloapps.io/token','openid offline_access','', 'Kilo OAuth 2.1: client id is your hosted client-metadata URL.'],
    ['kimi-coding','Kimi Code','device','https://auth.kimi.com/api/oauth/device_authorization','https://auth.kimi.com/api/oauth/token','','', 'Kimi device sign-in; Kimi Code client id required.'],
    ['muse-code','Muse Code','device','https://auth.meta.com/oidc/device/authorization/','https://auth.meta.com/oidc/device/token/','','1031625952748946','Meta device sign-in, public Muse client.'],
    ['openference','Openference','pkce','https://openference.com/oauth/authorize','https://api.openference.com/oauth/token','','', 'Browser sign-in; endpoints unverified, edit if changed.'],
    ['qoder','Qoder','pkce','https://qoder.com/device/selectAccounts','https://openapi.qoder.sh/api/v1/oauth/token','','', 'Browser sign-in; token endpoint unverified, edit if changed.'],
    ['trae','Trae','pkce','https://www.trae.ai/login','https://api.trae.ai/oauth/token','','', 'Browser sign-in; endpoints unverified, edit if changed.'],
    ['xai-oauth','xAI (Grok)','pkce','https://auth.x.ai/oauth2/authorize','https://auth.x.ai/oauth2/token','openid profile email offline_access grok-cli:access api:access','b1a00492-073a-47ea-816f-4c329264a828','xAI OAuth PKCE, public Grok CLI client.'],
    ['zed','Zed IDE','pkce','https://zed.dev/native_app_signin','https://cloud.zed.dev/oauth/token','','', 'Zed browser sign-in; token endpoint unverified, edit if changed.'],
    ['zed-hosted','Zed Hosted Models','pkce','https://zed.dev/native_app_signin','https://cloud.zed.dev/oauth/token','','', 'Zed browser sign-in for hosted models; token endpoint unverified.'],
  ].map(([id,name,kind,auth,token,scope,client,note])=>({id,name,kind,auth,token,scope,client,note}));
  const b64url=(buf)=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  async function pkce(){const v=b64url(crypto.getRandomValues(new Uint8Array(32)));const c=b64url(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v)));return{v,c};}
  const parse=(r)=>{try{return typeof r==='string'?JSON.parse(r):r;}catch{return{};}};
  function fields(p,extra){
    const client=h('input',{class:'input',type:'text',value:p.client||'',placeholder:'OAuth client ID','aria-label':'OAuth client ID',autocomplete:'off'});
    const auth=h('input',{class:'input',type:'text',value:p.auth,'aria-label':'Authorize or device endpoint',autocomplete:'off'});
    const token=h('input',{class:'input',type:'text',value:p.token,'aria-label':'Token endpoint',autocomplete:'off'});
    const err=h('p',{class:'field-hint',role:'alert'});
    const body=h('div',{class:'vault-form'},
      h('label',{class:'field-label'},'Client ID',client),
      h('label',{class:'field-label'},p.kind==='device'?'Device endpoint':'Authorize endpoint',auth),
      h('label',{class:'field-label'},'Token endpoint',token),...(extra||[]),err);
    return{client,auth,token,err,body};
  }
  function connectPkce(p){
    const redirect=h('input',{class:'input',type:'text',value:p.id.startsWith('antigravity')||p.id==='agy'?'http://localhost:51121/oauth-callback':'myapp://oauth/callback','aria-label':'Redirect URI',autocomplete:'off'});
    const code=h('input',{class:'input',type:'text',placeholder:'Authorization code from redirect','aria-label':'Authorization code',autocomplete:'off'});
    const f=fields(p,[h('label',{class:'field-label'},'Redirect URI',redirect),h('label',{class:'field-label'},'Code',code)]);
    let verifier='';
    const openBtn=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      if(!f.client.value.trim()){f.err.textContent='Enter the OAuth client ID first.';return;}
      const{v,c}=await pkce();verifier=v;
      const u=new URL(f.auth.value.trim());
      u.search=new URLSearchParams({response_type:'code',client_id:f.client.value.trim(),redirect_uri:redirect.value.trim(),scope:p.scope,state:b64url(crypto.getRandomValues(new Uint8Array(16))),code_challenge:c,code_challenge_method:'S256',access_type:'offline',prompt:'consent'});
      window.open(u.toString(),'_blank','noopener');f.err.textContent='Sign in in the browser, then enter the code from the redirect.';
    }},'Open sign-in');
    const save=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      if(!verifier||!code.value.trim()){f.err.textContent='Open sign-in first, then enter the code.';return;}
      try{const body=JSON.stringify({grant_type:'authorization_code',code:code.value.trim(),client_id:f.client.value.trim(),redirect_uri:redirect.value.trim(),code_verifier:verifier});
        const r=parse(await bridge.exchangeOAuthCode(f.token.value.trim(),body,'application/x-www-form-urlencoded'));
        f.err.textContent=r.success?`${p.name} connected. Token stays in the engine key store.`:`Exchange failed (status ${r.status||'?'}); check client ID, redirect URI and code.`;
        if(r.success)code.value='';
      }catch(e){f.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Connect');
    openDialog({title:`Connect ${p.name}`,description:p.note,size:'sm',body:f.body,footer:[openBtn,save]});
  }
  function connectDevice(p){
    const f=fields(p);let timer=null;
    const start=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      if(!f.client.value.trim()){f.err.textContent='Enter the OAuth client ID first.';return;}
      try{
        const startBody=JSON.stringify({client_id:f.client.value.trim(),scope:p.scope});
        const d=parse(await bridge.exchangeOAuthCode(f.auth.value.trim(),startBody,'application/x-www-form-urlencoded'));
        const userCode=d.user_code||d.code, verify=d.verification_uri_complete||d.verification_uri||d.verificationUrl, deviceCode=d.device_code||d.code;
        if(!deviceCode||!verify){f.err.textContent=`Device request failed (status ${d.status||'?'}${d.error?': '+d.error:''}). Check client ID and endpoint.`;return;}
        f.err.textContent=`Open ${verify} and enter code: ${userCode}. Waiting for approval…`;
        window.open(verify,'_blank','noopener');
        const interval=Math.max(2,(d.interval||5))*1000;let tries=0;
        const poll=async()=>{tries++;
          try{const body=JSON.stringify({grant_type:'urn:ietf:params:oauth:grant-type:device_code',device_code:deviceCode,client_id:f.client.value.trim()});
            const r=parse(await bridge.exchangeOAuthCode(f.token.value.trim(),body,'application/x-www-form-urlencoded'));
            if(r.success){f.err.textContent=`${p.name} connected. Token stays in the engine key store.`;return;}
            if(r.error==='authorization_pending'||r.error==='slow_down'){if(tries<120)timer=setTimeout(poll,interval+(r.error==='slow_down'?5000:0));return;}
            f.err.textContent=`Sign-in stopped: ${r.error||('status '+(r.status||'?'))}.`;
          }catch(e){f.err.textContent=redactSecrets(e?.message||String(e),200);}
        };
        timer=setTimeout(poll,interval);
      }catch(e){f.err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Start sign-in');
    openDialog({title:`Connect ${p.name}`,description:p.note,size:'sm',body:f.body,footer:[start]});
  }
  function connectCursor(p){
    const f=fields(p);
    const start=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      const{v,c}=await pkce();const uuid=crypto.randomUUID?crypto.randomUUID():b64url(crypto.getRandomValues(new Uint8Array(16)));
      const u=new URL(f.auth.value.trim());u.search=new URLSearchParams({challenge:c,uuid,mode:'login',redirectTarget:'cli'});
      window.open(u.toString(),'_blank','noopener');f.err.textContent='Sign in to Cursor in the browser. Waiting…';
      let tries=0;const poll=async()=>{tries++;
        try{const r=await fetch(`${f.token.value.trim()}?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(v)}`);
          if(r.ok){const data=await r.json().catch(()=>({}));
            if(data.accessToken||data.access_token){await bridge.setAuthKey(data.accessToken||data.access_token,'cursor','oauth');f.err.textContent='Cursor connected. Token stays in the engine key store.';return;}}
          if(tries<60)setTimeout(poll,3000);else f.err.textContent='Timed out waiting for Cursor sign-in.';
        }catch(e){if(tries<60)setTimeout(poll,3000);else f.err.textContent=redactSecrets(e?.message||String(e),200);}
      };setTimeout(poll,3000);
    }},'Open Cursor sign-in');
    openDialog({title:`Connect ${p.name}`,description:p.note,size:'sm',body:f.body,footer:[start]});
  }
  function connect(p){if(p.kind==='device')connectDevice(p);else if(p.kind==='cursor')connectCursor(p);else connectPkce(p);}
  function open(){
    const body=h('div',{class:'vault-screen'},
      h('p',{class:'field-hint'},'Every provider below connects by real sign-in: browser PKCE, device code, or Cursor deep-control. No cookie or token paste.'),
      h('ul',{class:'vault-list'},...LIST.map(p=>h('li',{class:'vault-row'},
        h('div',{class:'vault-row-text'},h('p',{class:'vault-row-name'},p.name),h('p',{class:'vault-row-sub'},p.note)),
        h('div',{class:'vault-row-actions'},h('button',{type:'button',class:'btn btn-default btn-sm',onclick:()=>connect(p)},'Connect'))))));
    openDialog({title:'OAuth providers',description:'Sign in with a provider account instead of pasting an API key.',body,size:'lg',align:'top'});
  }
  function installRoutedModel(){
    // Live routed-model chip beside the composer model selector (Free Router
    // label lives there): updated from the engine request ledger in
    // 58-context-tree.js, never static text.
    const paint=()=>{
      for(const btn of doc.querySelectorAll('[data-slot="model-selector-trigger"]')){
        if(btn.parentElement?.querySelector('.routed-model-chip'))continue;
        const chip=h('span',{class:'routed-model-chip field-hint','data-slot':'routed-model',role:'status','aria-live':'polite',title:'Model the last request actually went to'},'');
        btn.after(chip);
      }
    };
    paint();new MutationObserver(paint).observe(doc.body,{childList:true,subtree:true});
    window.__setRoutedModel=(model)=>{for(const chip of doc.querySelectorAll('.routed-model-chip'))chip.textContent=model?('→ '+model):'';};
  }
  function install(app){
    try{installRoutedModel();}catch(e){}
    for(const footer of doc.querySelectorAll('.sidebar-footer')){
      if(footer.querySelector('.oauth-open'))continue;
      const btn=h('button',{type:'button',class:'btn btn-ghost btn-sm oauth-open',onclick:()=>{app.setMobileSidebar?.(false);open();}},'OAuth');
      footer.appendChild(btn);
    }
  }
  const api={install,open,LIST};
  if(typeof window!=='undefined')window.__oauthProviders=api;
  return api;
})();
