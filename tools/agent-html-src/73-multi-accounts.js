/* Multiple accounts per provider (OmniRoute-style connections).
   Each account has its own stable device identity in the engine, so
   accounts present as separate devices. This reduces account linking;
   it cannot guarantee a provider will not detect or ban an account. */
const MultiAccounts = (() => {
  const parse=(r)=>{try{return typeof r==='string'?JSON.parse(r):r;}catch{return{};}};
  async function cmd(action,provider,extra){
    return parse(await bridge.exchangeOAuthCode('https://accounts.local/action',
      JSON.stringify({__account_action:{action,provider,...(extra||{})}}),'application/json'));
  }
  function render(provider,onAdd){
    const wrap=h('div',{class:'multi-accounts'});
    const list=h('ul',{class:'vault-list'});
    const note=h('p',{class:'field-hint'},'Accounts rotate least-used first; on auth/quota error the next account is tried automatically. Each account has its own stable device identity, which reduces linking but cannot guarantee no detection or ban.');
    const strat=h('select',{class:'input','aria-label':'Account rotation strategy',onchange:async()=>{await cmd('set-strategy',provider,{strategy:strat.value});paint();}},
      h('option',{value:'least-used'},'Least used (round-robin)'),
      h('option',{value:'fill-first'},'Fill first (active account first)'));
    const addBtn=h('button',{type:'button',class:'btn btn-default btn-sm',onclick:()=>onAdd&&onAdd()},'Add account');
    async function paint(){
      list.replaceChildren(h('li',{class:'vault-row'},'Loading accounts…'));
      try{
        const out=await cmd('list',provider);
        strat.value=out.strategy||'least-used';
        const accounts=out.accounts||[];
        if(!accounts.length){list.replaceChildren(h('li',{class:'vault-row'},'No account yet. Connect the first one.'));return;}
        list.replaceChildren(...accounts.map(a=>h('li',{class:'vault-row'},
          h('div',{class:'vault-row-text'},
            h('p',{class:'vault-row-name'},(a.active?'● ':'')+a.label+(a.enabled?'':' (disabled)')),
            h('p',{class:'vault-row-sub'},`${a.masked} · device ${a.deviceId||'—'} · used ${a.useCount||0}×${a.cooldownUntil&&a.cooldownUntil*1000>Date.now()?' · cooling down':''}`)),
          h('div',{class:'vault-row-actions'},
            h('button',{type:'button',class:'btn btn-default btn-sm',onclick:async()=>{await cmd('set-active',provider,{id:a.id});paint();}},'Active'),
            h('button',{type:'button',class:'btn btn-default btn-sm',onclick:async()=>{
              const label=prompt('Account label',a.label);if(label){await cmd('rename',provider,{id:a.id,label});paint();}}},'Rename'),
            h('button',{type:'button',class:'btn btn-default btn-sm',onclick:async()=>{await cmd(a.enabled?'disable':'enable',provider,{id:a.id});paint();}},a.enabled?'Disable':'Enable'),
            h('button',{type:'button',class:'btn btn-default btn-sm',onclick:async()=>{
              if(confirm(`Delete ${a.label}?`)){await cmd('delete',provider,{id:a.id});paint();}}},'Delete')))));
      }catch(e){list.replaceChildren(h('li',{class:'vault-row'},'Accounts unavailable in this build.'));}
    }
    wrap.append(h('p',{class:'field-label'},'Accounts'),note,
      h('label',{class:'field-label'},'Rotation',strat),list,addBtn);
    paint();
    wrap.refresh=paint;
    return wrap;
  }
  function open(provider,name,onAdd){
    const body=h('div',{class:'vault-screen'},render(provider,onAdd));
    openDialog({title:`${name} accounts`,description:'Multiple accounts, automatic fallback, separate device identity per account.',body,size:'lg',align:'top'});
  }
  const api={cmd,render,open};
  if(typeof window!=='undefined')window.__multiAccounts=api;
  return api;
})();
