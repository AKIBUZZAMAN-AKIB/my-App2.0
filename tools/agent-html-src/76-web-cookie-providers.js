/* Web-cookie providers: paste your own web session credential per provider.
   Stored only in the engine key store (auth type web_cookie), never shown
   back. Only providers with a real engine chat executor are listed.
   Warning shown before saving: using a web session outside the site may
   violate provider terms and can get the account flagged or banned. */
const WebCookieProviders = (() => {
  const LIST = [{"id": "blackbox-web", "name": "Blackbox Web (Subscription)", "site": "https://app.blackbox.ai", "label": "session cookie", "how": "Copy __Secure-authjs.session-token value or the full Cookie header from app.blackbox.ai.", "ready": true, "note": "Chat ready: session cookie + validated-token executor."}, {"id": "claude-web", "name": "Claude Web", "site": "https://claude.ai", "label": "sessionKey cookie", "how": "DevTools > Application > Cookies > claude.ai: copy the sessionKey value.", "ready": true, "note": "Chat ready. Paste the full Cookie header if sessionKey alone gets 403. Paid accounts risk a ban (provider warning)."}, {"id": "deepseek-web", "name": "DeepSeek Web", "site": "https://chat.deepseek.com", "label": "userToken", "how": "chat.deepseek.com logged in > DevTools > Application > Local Storage > https://chat.deepseek.com > userToken. Full JSON or raw value both work.", "ready": true, "note": "Chat ready: native proof-of-work executor."}, {"id": "gemini-web", "name": "Gemini Web (Free)", "site": "https://gemini.google.com", "label": "cookie header / __Secure-1PSID", "how": "Paste full cookie header, __Secure-1PSID value, or JSON cookie export from gemini.google.com; include __Secure-1PSIDTS/__Secure-1PSIDCC when available.", "ready": true, "note": "Chat ready: full cookie jar executor. Paste ALL gemini.google.com cookies, not only __Secure-1PSID."}, {"id": "huggingchat", "name": "HuggingChat (Free)", "site": "https://huggingface.co/chat", "label": "full Cookie header", "how": "Paste full Cookie header from huggingface.co/chat including hf-chat.", "ready": true, "note": "Chat ready: conversation + JSONL stream executor."}, {"id": "kimi-web", "name": "Kimi Web", "site": "https://www.kimi.ai", "label": "access_token", "how": "Paste access_token from www.kimi.ai DevTools > Application > Local Storage; legacy kimi-auth cookie also accepted.", "ready": true, "note": "Chat ready: Connect-RPC executor with your kimi-auth JWT."}, {"id": "notion-web", "name": "Notion AI Web (Experimental)", "site": "https://www.notion.so", "label": "token_v2 value", "how": "Paste only token_v2 cookie VALUE from app.notion.com, not token_v2= or full header.", "ready": true, "note": "Chat ready: token_v2 transcript executor. May 403 if used from a different network than login."}, {"id": "perplexity-web", "name": "Perplexity Web (Pro/Max)", "site": "https://www.perplexity.ai", "label": "session cookie header", "how": "Paste Perplexity session cookie header (__Secure-pplx.session. and pplx.session-id) or legacy __Secure-next-auth.session-token.", "ready": true, "note": "Chat ready. Include cf_clearance in the cookie header; Cloudflare may still block."}, {"id": "t3-web", "name": "t3.chat (Pro/Free)", "site": "https://t3.chat", "label": "convex-session-id + Cookie", "how": "Copy convex-session-id from t3.chat Local Storage plus Cookie header from any request; paste both.", "ready": true, "note": "Chat ready: Cookie + convex-session-id executor. Paid t3.chat account required."}, {"id": "venice-web", "name": "Venice Web (Privacy)", "site": "https://venice.ai", "label": "__client cookie", "how": "Paste __client cookie value from .clerk.venice.ai (DevTools > Application > Cookies).", "ready": true, "note": "Chat ready: Clerk session + attestation executor. Cloudflare may block non-browser TLS."}];
  const parse=(r)=>{try{return typeof r==='string'?JSON.parse(r):r;}catch{return{};}};
  function connect(p){
    const cred=h('textarea',{class:'input',rows:'4',placeholder:p.label,'aria-label':p.label,autocomplete:'off',spellcheck:'false'});
    const err=h('p',{class:'field-hint',role:'alert'});
    const status=h('p',{class:'field-hint'});
    const accountsEl=MultiAccounts.render(p.id,()=>{cred.focus();err.textContent='Paste the new account credential, then tap Save as new account.';});
    const body=h('div',{class:'vault-form'},accountsEl,
      h('p',{class:'field-hint'},p.how),
      h('p',{class:'field-hint'},'Warning: using your web session outside the site may violate the provider terms and can get your account flagged or banned. The credential is short-lived; re-paste when it expires. Never share it with anyone.'),
      h('p',{class:'field-hint'},p.note||'Chat route implemented in this app.'),
      h('label',{class:'field-label'},p.label,cred),status,err);
    const openSite=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{try{const kit=window.NativeKit||window.nativeKit?.();if(kit?.browser?.openExternal)await kit.browser.openExternal(p.site);else if(window.Capacitor?.Plugins?.NativeKitCustom?.openUrl)await window.Capacitor.Plugins.NativeKitCustom.openUrl({url:p.site});else window.open(p.site,'_blank','noopener');}catch(e){}}},'Open site');
    const save=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      const v=cred.value.trim();
      if(!v){err.textContent='Paste the credential first.';return;}
      try{await bridge.setAuthKey(v,p.id,'web_cookie');cred.value='';
        err.textContent=`${p.name} connected. Credential stays in the engine key store.`;
        refreshStatus();accountsEl.refresh&&accountsEl.refresh();
      }catch(e){err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Save credential');
    const remove=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      try{await bridge.deleteAuth(p.id);err.textContent=`${p.name} credential removed.`;refreshStatus();}
      catch(e){err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Remove');
    async function refreshStatus(){
      try{const s=parse(await bridge.getAuthStatus(p.id));
        status.textContent=s.hasKey||s.has_key?`Saved credential: ${s.masked||'***'}`:'No credential saved yet.';
      }catch(e){status.textContent='';}
    }
    refreshStatus();
    const saveNew=h('button',{type:'button',class:'btn btn-default',onclick:async()=>{
      const v=cred.value.trim();if(!v){err.textContent='Paste the credential first.';return;}
      const label=prompt('Label for the new account (optional)','')||'';
      try{await MultiAccounts.cmd('add',p.id,{authType:'web_cookie',key:v,label});cred.value='';
        err.textContent=`${p.name} account added with its own device identity.`;refreshStatus();accountsEl.refresh&&accountsEl.refresh();
      }catch(e){err.textContent=redactSecrets(e?.message||String(e),200);}
    }},'Save as new account');
    openDialog({title:`Connect ${p.name}`,description:'Paste your own web session credential.',size:'lg',body,footer:[openSite,remove,saveNew,save]});
  }
  function open(){
    const body=h('div',{class:'vault-screen'},
      h('p',{class:'field-hint'},'Web-cookie providers use your browser web session instead of an API key. Every provider listed here has a working chat route in this app. Using a web session outside the site may violate provider terms and risk your account.'),
      h('ul',{class:'vault-list'},...LIST.map(p=>h('li',{class:'vault-row'},
        h('div',{class:'vault-row-text'},h('p',{class:'vault-row-name'},p.name),h('p',{class:'vault-row-sub'},'Chat ready. '+(p.note?p.note+' ':'')+p.how)),
        h('div',{class:'vault-row-actions'},h('button',{type:'button',class:'btn btn-default btn-sm',onclick:()=>connect(p)},'Connect'))))));
    openDialog({title:'Web Cookie providers',description:'Connect with a web session cookie/token instead of an API key.',body,size:'lg',align:'top'});
  }
  function install(app){
    for(const footer of doc.querySelectorAll('.sidebar-footer')){
      if(footer.querySelector('.web-cookie-open'))continue;
      const btn=h('button',{type:'button',class:'btn btn-ghost btn-sm web-cookie-open',onclick:()=>{app.setMobileSidebar?.(false);open();}},'Web Cookie');
      footer.appendChild(btn);
    }
  }
  const api={install,open,LIST,connect};
  if(typeof window!=='undefined')window.__webCookieProviders=api;
  return api;
})();
