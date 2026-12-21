/* OAuth providers: honest catalog. Ready = documented flow with the user's
   own OAuth client id. Unsupported entries say why; nothing is faked. */
const OAuthProviders = (() => {
  const LIST = [
    ['gemini-cli','Google Gemini (OAuth)','ready','https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token','https://www.googleapis.com/auth/generative-language.retriever https://www.googleapis.com/auth/cloud-platform','Sign in with Google using your own Google Cloud OAuth client.'],
    ['claude-code','Claude Code','ready','https://claude.ai/oauth/authorize','https://console.anthropic.com/v1/oauth/token','org:create_api_key user:profile user:inference','Anthropic OAuth; needs your own client id.'],
    ['codex','OpenAI Codex','ready','https://auth.openai.com/oauth/authorize','https://auth.openai.com/oauth/token','openid profile email offline_access','OpenAI OAuth; needs your own client id.'],
    ['github-copilot','GitHub Copilot','device',null,'https://github.com/login/oauth/access_token','read:user','GitHub device flow with your own GitHub OAuth app; Copilot plan required.'],
    ['ghe-copilot','GitHub Enterprise Copilot','device',null,null,'read:user','Device flow against your enterprise host.'],
    ['amazon-q','Amazon Q','device',null,'https://oidc.us-east-1.amazonaws.com/token','codewhisperer:completions','AWS Builder ID device flow; needs your own registered client.'],
    ['gitlab-duo','GitLab Duo','ready','https://gitlab.com/oauth/authorize','https://gitlab.com/oauth/token','ai_features read_user','Register your own GitLab OAuth application first.'],
    ['xai-oauth','xAI (Grok)','ready','https://auth.x.ai/oauth2/authorize','https://auth.x.ai/oauth2/token','openid profile offline_access','xAI OAuth; needs your own client id.'],
    ['antigravity','Antigravity','no',null,null,'','Undocumented backend with a copied client identity; not implemented.'],
    ['agy','Antigravity CLI','no',null,null,'','Same undocumented backend; token import would copy another app login.'],
    ['cline','Cline','no',null,null,'','No public third-party OAuth client registration.'],
    ['clinepass','ClinePass','no',null,null,'','Use its API key via Custom provider.'],
    ['codebuddy-cn','CodeBuddy CN','no',null,null,'','No public client registration; API key via Custom provider.'],
    ['cursor','Cursor','no',null,null,'','No public OAuth client registration.'],
    ['devin-cli','Devin CLI','no',null,null,'','Needs Devin own CLI session.'],
    ['devin-desktop','Devin Desktop','no',null,null,'','Session-key paste only.'],
    ['grok-build','Grok Build','no',null,null,'','CLI JWT paste only.'],
    ['kilocode','Kilo Code','no',null,null,'','Use Kilo Gateway API key, already built in.'],
    ['kimi-coding','Kimi Code','no',null,null,'','CLI OAuth client not public; API key via Custom provider.'],
    ['kiro','Kiro AI','no',null,null,'','Kiro terms prohibit third-party harness use.'],
    ['muse-code','Muse Code','no',null,null,'','Own-client device flow; API key via Custom provider.'],
    ['openference','Openference','no',null,null,'','No public OAuth client; API key via Custom provider.'],
    ['qoder','Qoder','no',null,null,'','No public OAuth client registration.'],
    ['trae','Trae','no',null,null,'','JWT paste only.'],
    ['zed','Zed IDE','no',null,null,'','Reads other apps keychain credentials; not implemented.'],
    ['zed-hosted','Zed Hosted Models','no',null,null,'','Tied to Zed own client.'],
  ].map(([id,name,kind,auth,token,scope,note])=>({id,name,kind,auth,token,scope,note}));
  const b64url = (buf)=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  async function pkce(){ const v=b64url(crypto.getRandomValues(new Uint8Array(32))); const c=b64url(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v))); return {v,c}; }
  function connect(p){
    const client=h('input',{class:'input',type:'text',placeholder:'Your OAuth client ID','aria-label':'OAuth client ID',autocomplete:'off'});
    const redirect=h('input',{class:'input',type:'text',value:'myapp://oauth/callback','aria-label':'Redirect URI',autocomplete:'off'});
    const code=h('input',{class:'input',type:'text',placeholder:'Paste authorization code after sign-in','aria-label':'Authorization code',autocomplete:'off'});
    const err=h('p',{class:'field-hint',role:'alert'}); let verifier='';
    const openBtn=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      if(!client.value.trim()){err.textContent='Enter your own OAuth client ID first. The app never embeds someone else\u2019s.';return;}
      const {v,c}=await pkce(); verifier=v;
      const u=new URL(p.auth); u.search=new URLSearchParams({response_type:'code',client_id:client.value.trim(),redirect_uri:redirect.value.trim(),scope:p.scope,state:b64url(crypto.getRandomValues(new Uint8Array(16))),code_challenge:c,code_challenge_method:'S256',access_type:'offline',prompt:'consent'});
      window.open(u.toString(),'_blank','noopener'); err.textContent='Sign in in the browser, then paste the code here.';
    }},'Open sign-in');
    const save=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      if(!verifier||!code.value.trim()){err.textContent='Open sign-in first, then paste the code.';return;}
      try{ const body=JSON.stringify({grant_type:'authorization_code',code:code.value.trim(),client_id:client.value.trim(),redirect_uri:redirect.value.trim(),code_verifier:verifier});
        const r=await bridge.exchangeOAuthCode(p.token,body,'application/json');
        const ok=typeof r==='string'?JSON.parse(r).success:r?.success;
        err.textContent=ok?`${p.name} connected. Token stays in the engine key store.`:'Exchange failed; check client ID, redirect URI and code.';
        if(ok) code.value='';
      }catch(e){ err.textContent=redactSecrets(e?.message||String(e),200); }
    }},'Connect');
    openDialog({title:`Connect ${p.name}`,description:p.note,size:'sm',
      body:h('div',{class:'vault-form'},h('label',{class:'field-label'},'Client ID',client),h('label',{class:'field-label'},'Redirect URI',redirect),h('label',{class:'field-label'},'Code',code),err),
      footer:[openBtn,save]});
  }
  function open(){
    const body=h('div',{class:'vault-screen'},
      h('p',{class:'field-hint'},'Ready providers use documented OAuth with your own client ID. Others are listed honestly with the reason they cannot be connected in-app.'),
      h('ul',{class:'vault-list'},...LIST.map(p=>h('li',{class:'vault-row'},
        h('div',{class:'vault-row-text'},h('p',{class:'vault-row-name'},p.name),h('p',{class:'vault-row-sub'},p.note)),
        h('div',{class:'vault-row-actions'},p.kind==='ready'
          ? h('button',{type:'button',class:'btn btn-default btn-sm',onclick:()=>connect(p)},'Connect')
          : h('span',{class:'field-hint'},p.kind==='device'?'Device flow: own client ID needed':'Not available'))))));
    openDialog({title:'OAuth providers',description:'Sign in with a provider account instead of pasting an API key.',body,size:'lg',align:'top'});
  }
  function install(app){
    for(const footer of doc.querySelectorAll('.sidebar-footer')){
      if(footer.querySelector('.oauth-open')) continue;
      const btn=h('button',{type:'button',class:'btn btn-ghost btn-sm oauth-open',onclick:()=>{app.setMobileSidebar?.(false);open();}},'OAuth');
      footer.appendChild(btn);
    }
  }
  const api={install,open,LIST};
  if(typeof window!=='undefined') window.__oauthProviders=api;
  return api;
})();
