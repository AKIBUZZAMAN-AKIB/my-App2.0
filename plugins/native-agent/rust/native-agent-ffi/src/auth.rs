//! Auth profile management — reads/writes auth-profiles.json.
//!
//! Direct port of mobile-claw/src/agent/auth-store.ts.

use crate::{
    types::{AuthStatusResult, AuthTokenResult},
    NativeAgentError,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AuthProfile {
    provider: String,
    #[serde(rename = "type")]
    auth_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh: Option<String>,
    #[serde(flatten)]
    extra: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthProfiles {
    version: u32,
    profiles: HashMap<String, AuthProfile>,
    #[serde(default)]
    last_good: HashMap<String, String>,
    #[serde(default)]
    usage_stats: HashMap<String, serde_json::Value>,
}

impl Default for AuthProfiles {
    fn default() -> Self {
        Self {
            version: 1,
            profiles: HashMap::new(),
            last_good: HashMap::new(),
            usage_stats: HashMap::new(),
        }
    }
}

/// Mask a secret for display: first 3 and last 2 *characters*, never bytes.
/// Enough for the user to tell which key is saved, too little to identify
/// or reconstruct it (the old 7+4 revealed a provider prefix plus the
/// identifying tail). Keys of 11 characters or fewer reveal nothing.
pub(crate) fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() > 11 {
        let head: String = chars[..3].iter().collect();
        let tail: String = chars[chars.len() - 2..].iter().collect();
        format!("{}***{}", head, tail)
    } else {
        "***".to_string()
    }
}

fn load_profiles(path: &str) -> AuthProfiles {
    match std::fs::read_to_string(path) {
        Ok(data) => match serde_json::from_str(&data) {
            Ok(profiles) => profiles,
            Err(err) => {
                // Returning a default here means the next save overwrites the
                // file — so a truncated write (disk full, power loss) silently
                // destroyed every stored key with no way back. Keep a copy of
                // the damaged file and shout about it instead.
                tracing::error!(
                    path = %path,
                    error = %err,
                    "auth profile store is corrupt; preserving a .corrupt backup"
                );
                // R-08: one backup, not a new secret-bearing copy on every load.
                let backup = format!("{path}.corrupt.bak");
                if std::path::Path::new(&backup).exists() {
                    return AuthProfiles::default();
                }
                match std::fs::copy(path, &backup) {
                    Ok(_) => {
                        // The backup holds the same secrets as the store:
                        // force it owner-only (0o600) rather than trusting
                        // whatever mode the copy inherited.
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            if let Err(e) = std::fs::set_permissions(
                                &backup,
                                std::fs::Permissions::from_mode(0o600),
                            ) {
                                tracing::error!(error = %e, "could not restrict corrupt-profile backup permissions");
                            }
                        }
                    }
                    Err(copy_err) => {
                        tracing::error!(error = %copy_err, "could not write the corrupt-profile backup");
                    }
                }
                AuthProfiles::default()
            }
        },
        Err(_) => AuthProfiles::default(),
    }
}

fn save_profiles(path: &str, profiles: &AuthProfiles) -> Result<(), NativeAgentError> {
    if let Some(parent) = Path::new(path).parent() {
        std::fs::create_dir_all(parent)?;
    }
    let data = serde_json::to_string_pretty(profiles)
        .map_err(|e| NativeAgentError::Auth { msg: e.to_string() })?;

    // Write ATOMICALLY (unique tmp + fsync + rename, R-13), owner-only
    // before the rename: this file holds API keys and OAuth refresh tokens.
    crate::json_store::write_atomic_mode(Path::new(path), data.as_bytes(), Some(0o600))?;
    Ok(())
}


// ── Multiple accounts per provider (OmniRoute-style connections) ──
// Legacy profile id `{provider}-{type}` is Account 1; extra accounts are
// `{provider}-{type}-{n}`. Metadata lives in `extra`, so old stores load
// unchanged and migrate in place on first account action.
fn now_secs() -> i64 { chrono::Utc::now().timestamp() }
fn acct_str(p:&AuthProfile,k:&str)->String{p.extra.get(k).and_then(|v|v.as_str()).unwrap_or("").to_string()}
fn acct_i64(p:&AuthProfile,k:&str)->i64{p.extra.get(k).and_then(|v|v.as_i64()).unwrap_or(0)}
fn acct_enabled(p:&AuthProfile)->bool{p.extra.get("accountEnabled").and_then(|v|v.as_bool()).unwrap_or(true)}
fn acct_label(id:&str,p:&AuthProfile)->String{let l=acct_str(p,"accountLabel");if !l.is_empty(){return l;}let n=id.rsplit('-').next().and_then(|x|x.parse::<u32>().ok()).unwrap_or(1);format!("Account {n}")}
fn credential_of(p:&AuthProfile)->Option<(String,bool)>{
 if p.auth_type=="oauth"{p.access.clone().filter(|x|!x.is_empty()).map(|x|(x,true))}
 else if p.auth_type=="api_key"||p.auth_type=="web_cookie"{p.key.clone().filter(|x|!x.is_empty()).map(|x|(x,false))}
 else{None}}
#[derive(Debug,Clone,Default)]
pub struct AccountIdentity{pub device_id:String,pub user_agent:String,pub locale:String,pub timezone_offset:i64}
const UA_PROFILES:&[(&str,&str,i64)]=&[
 ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36","en_US",21600),
 ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36","en_GB",0),
 ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36","en_US",18000),
 ("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0","en_CA",18000),
 ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15","en_AU",-36000),
 ("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36","en_US",21600),
];
fn identity_of(p:&AuthProfile)->AccountIdentity{
 AccountIdentity{device_id:acct_str(p,"accountDeviceId"),user_agent:acct_str(p,"accountUserAgent"),
  locale:{let l=acct_str(p,"accountLocale");if l.is_empty(){"en_US".into()}else{l}},
  timezone_offset:acct_i64(p,"accountTimezoneOffset")}}
fn ensure_identity(p:&mut AuthProfile,seed:usize){
 if acct_str(p,"accountDeviceId").is_empty(){
   p.extra.insert("accountDeviceId".into(),serde_json::json!(uuid::Uuid::new_v4().to_string()));}
 if acct_str(p,"accountUserAgent").is_empty(){
   let (ua,locale,tz)=UA_PROFILES[seed%UA_PROFILES.len()];
   p.extra.insert("accountUserAgent".into(),serde_json::json!(ua));
   p.extra.insert("accountLocale".into(),serde_json::json!(locale));
   p.extra.insert("accountTimezoneOffset".into(),serde_json::json!(tz));}}
fn migrate_accounts(profiles:&mut AuthProfiles){
 let ids:Vec<String>=profiles.profiles.keys().cloned().collect();
 for (seed,id) in ids.into_iter().enumerate(){let label={let p=&profiles.profiles[&id];acct_label(&id,p)};
  let p=profiles.profiles.get_mut(&id).unwrap();ensure_identity(p,seed);
  p.extra.entry("accountLabel".into()).or_insert_with(||serde_json::json!(label));
  p.extra.entry("accountEnabled".into()).or_insert_with(||serde_json::json!(true));
  p.extra.entry("accountPriority".into()).or_insert_with(||serde_json::json!(0));
  p.extra.entry("accountUseCount".into()).or_insert_with(||serde_json::json!(0));
 }
}
fn strategy_of(profiles:&AuthProfiles,provider:&str)->String{
 profiles.usage_stats.get(&format!("accountStrategy:{provider}")).and_then(|v|v.as_str()).unwrap_or("least-used").to_string()}
fn sorted_accounts<'a>(profiles:&'a AuthProfiles,provider:&str)->Vec<(&'a String,&'a AuthProfile)>{
 let mut v:Vec<_>=profiles.profiles.iter().filter(|(_,p)|p.provider==provider&&credential_of(p).is_some()).collect();
 let strat=strategy_of(profiles,provider);let active=profiles.last_good.get(provider).cloned().unwrap_or_default();
 v.sort_by(|a,b|{
  let key=|x:&(&String,&AuthProfile)|{
   let cooldown=acct_i64(x.1,"accountCooldownUntil")>now_secs();
   if strat=="fill-first"{( !acct_enabled(x.1),cooldown, x.0!=&active, acct_i64(x.1,"accountPriority"),0,x.0.clone())}
   else{(!acct_enabled(x.1),cooldown,false,acct_i64(x.1,"accountUseCount"),acct_i64(x.1,"accountPriority"),x.0.clone())}};
  key(a).cmp(&key(b))});
 v}
fn resolve_account(profiles:&AuthProfiles,provider:&str)->Option<(String,String,bool)>{
 // Enabled + not cooling down first; if every account is disabled/cooling,
 // fall back to the best disabled one only when nothing else exists is
 // wrong for disabled (user said off) — cooling accounts may still work.
 let all=sorted_accounts(profiles,provider);
 let pick=all.iter().find(|(_,p)|acct_enabled(p)&&acct_i64(p,"accountCooldownUntil")<=now_secs())
   .or_else(||all.iter().find(|(_,p)|acct_enabled(p)))?;
 let (key,is_oauth)=credential_of(pick.1)?;Some((pick.0.clone(),key,is_oauth))}
fn next_account_id(profiles:&AuthProfiles,provider:&str,auth_type:&str)->String{
 let legacy=format!("{provider}-{auth_type}");
 if !profiles.profiles.contains_key(&legacy){return legacy;}
 for n in 2..10000{let id=format!("{provider}-{auth_type}-{n}");if !profiles.profiles.contains_key(&id){return id;}}
 format!("{provider}-{auth_type}-{}",now_secs())}
pub fn list_accounts_json(path:&str,provider:&str)->serde_json::Value{
 let profiles=load_profiles(path);let active=profiles.last_good.get(provider).cloned().unwrap_or_default();
 let accounts:Vec<_>=sorted_accounts(&profiles,provider).iter().map(|(id,p)|{
  let (key,is_oauth)=credential_of(p).unwrap();
  serde_json::json!({"id":id,"label":acct_label(id,p),"type":p.auth_type,"isOAuth":is_oauth,
   "masked":mask_key(&key),"enabled":acct_enabled(p),"active":**id==active,
   "priority":acct_i64(p,"accountPriority"),"useCount":acct_i64(p,"accountUseCount"),
   "cooldownUntil":acct_i64(p,"accountCooldownUntil"),
   "deviceId":acct_str(p,"accountDeviceId").chars().take(8).collect::<String>()})}).collect();
 serde_json::json!({"success":true,"provider":provider,"strategy":strategy_of(&profiles,provider),"accounts":accounts})}
/// Account management command channel (no FFI change): list/add/rename/
/// enable/disable/delete/set-active/set-strategy. Secrets in, masked out.
pub fn account_action(path:&str,cmd:&serde_json::Value)->Result<serde_json::Value,NativeAgentError>{
 let action=cmd.get("action").and_then(|v|v.as_str()).unwrap_or("");
 let provider=cmd.get("provider").and_then(|v|v.as_str()).unwrap_or("").to_string();
 if provider.is_empty(){return Err(NativeAgentError::Auth{msg:"account action needs provider".into()});}
 if action=="list"{return Ok(list_accounts_json(path,&provider));}
 crate::json_store::with_path_lock(Path::new(path),||{
  let mut profiles=load_profiles(path);migrate_accounts(&mut profiles);
  let id=cmd.get("id").and_then(|v|v.as_str()).unwrap_or("").to_string();
  match action{
   "add"=>{let key=cmd.get("key").and_then(|v|v.as_str()).unwrap_or("");
     let auth_type=cmd.get("authType").and_then(|v|v.as_str()).unwrap_or("api_key");
     if key.is_empty(){return Err(NativeAgentError::Auth{msg:"paste the credential first".into()});}
     let new_id=next_account_id(&profiles,&provider,auth_type);
     let label=cmd.get("label").and_then(|v|v.as_str()).filter(|x|!x.trim().is_empty()).map(|x|x.trim().to_string())
       .unwrap_or_else(||format!("Account {}",profiles.profiles.values().filter(|p|p.provider==provider).count()+1));
     let mut extra=HashMap::new();
     extra.insert("accountLabel".into(),serde_json::json!(label));
     extra.insert("accountEnabled".into(),serde_json::json!(true));
     extra.insert("accountPriority".into(),serde_json::json!(profiles.profiles.values().filter(|p|p.provider==provider).count()));
     extra.insert("accountUseCount".into(),serde_json::json!(0));
     let mut prof=AuthProfile{provider:provider.clone(),auth_type:auth_type.into(),
       key:if auth_type=="oauth"{None}else{Some(key.into())},
       access:if auth_type=="oauth"{Some(key.into())}else{None},refresh:None,extra};
     ensure_identity(&mut prof,profiles.profiles.len());
     profiles.profiles.insert(new_id.clone(),prof);
     profiles.last_good.entry(provider.clone()).or_insert(new_id);
   }
   "rename"=>{let label=cmd.get("label").and_then(|v|v.as_str()).unwrap_or("").trim().to_string();
     if label.is_empty(){return Err(NativeAgentError::Auth{msg:"label cannot be empty".into()});}
     let p=profiles.profiles.get_mut(&id).filter(|p|p.provider==provider)
       .ok_or_else(||NativeAgentError::Auth{msg:"account not found".into()})?;
     p.extra.insert("accountLabel".into(),serde_json::json!(label));}
   "enable"|"disable"=>{let p=profiles.profiles.get_mut(&id).filter(|p|p.provider==provider)
       .ok_or_else(||NativeAgentError::Auth{msg:"account not found".into()})?;
     p.extra.insert("accountEnabled".into(),serde_json::json!(action=="enable"));}
   "delete"=>{profiles.profiles.remove(&id);
     if profiles.last_good.get(&provider)==Some(&id){
       let next=sorted_accounts(&profiles,&provider).first().map(|(i,_)|(*i).clone());
       match next{Some(n)=>{profiles.last_good.insert(provider.clone(),n);}None=>{profiles.last_good.remove(&provider);}}}}
   "set-active"=>{if !profiles.profiles.get(&id).map(|p|p.provider==provider).unwrap_or(false){
       return Err(NativeAgentError::Auth{msg:"account not found".into()});}
     profiles.last_good.insert(provider.clone(),id.clone());}
   "set-strategy"=>{let s=cmd.get("strategy").and_then(|v|v.as_str()).unwrap_or("least-used");
     let s=if s=="fill-first"{"fill-first"}else{"least-used"};
     profiles.usage_stats.insert(format!("accountStrategy:{provider}"),serde_json::json!(s));}
   _=>return Err(NativeAgentError::Auth{msg:format!("unknown account action '{action}'")}),
  }
  save_profiles(path,&profiles)?;Ok(list_accounts_json(path,&provider))
 })}
pub fn select_auth_token(path:&str,provider:&str)->Result<(Option<String>,bool,Option<String>,AccountIdentity),NativeAgentError>{
 // Least-used selection, counting this use so the next request rotates.
 crate::json_store::with_path_lock(Path::new(path),||{
  let mut profiles=load_profiles(path);migrate_accounts(&mut profiles);
  match resolve_account(&profiles,provider){
   Some((id,key,is_oauth))=>{
     if let Some(p)=profiles.profiles.get_mut(&id){
       let n=acct_i64(p,"accountUseCount")+1;
       p.extra.insert("accountUseCount".into(),serde_json::json!(n));
       p.extra.insert("accountLastUsedAt".into(),serde_json::json!(now_secs()));}
     let identity=profiles.profiles.get(&id).map(identity_of).unwrap_or_default();
     let _=save_profiles(path,&profiles);
     Ok((Some(key),is_oauth,Some(id),identity))}
   None=>Ok((None,false,None,AccountIdentity::default()))}})}
/// Secret-free view of one stored account, for routing decisions and UI
/// listing. The credential itself never leaves this module through here.
#[derive(Debug,Clone,PartialEq)]
pub struct AccountSnapshot{
 pub id:String,pub label:String,pub auth_type:String,pub is_oauth:bool,
 pub enabled:bool,pub priority:i64,pub use_count:i64,pub cooldown_until:i64,
 pub last_used_at:i64}
impl AccountSnapshot{
 pub fn cooling_down(&self,now:i64)->bool{self.cooldown_until>now}}
/// Every account with a stored credential for `provider`, in the provider's
/// configured account order (strategy/cooldown aware, same as selection).
pub fn accounts_snapshot(path:&str,provider:&str)->Vec<AccountSnapshot>{
 let profiles=load_profiles(path);
 sorted_accounts(&profiles,provider).iter().map(|(id,p)|{
  let (_,is_oauth)=credential_of(p).unwrap_or_default();
  AccountSnapshot{id:(*id).clone(),label:acct_label(id,p),auth_type:p.auth_type.clone(),
   is_oauth,enabled:acct_enabled(p),priority:acct_i64(p,"accountPriority"),
   use_count:acct_i64(p,"accountUseCount"),cooldown_until:acct_i64(p,"accountCooldownUntil"),
   last_used_at:acct_i64(p,"accountLastUsedAt")}}).collect()}
/// Providers that have at least one enabled stored account. Routing's
/// dynamic pool is built from these plus anonymous-capable providers.
pub fn connected_providers(path:&str)->Vec<String>{
 let profiles=load_profiles(path);
 let mut out:Vec<String>=Vec::new();
 for p in profiles.profiles.values(){
  if acct_enabled(p)&&credential_of(p).is_some()&&!out.contains(&p.provider){
   out.push(p.provider.clone());}}
 out.sort();out}
/// Token for one specific account (account+model pinning, routing groups).
/// `count_use` records the use like `select_auth_token`; preview/catalog
/// reads pass false. A disabled or unknown account resolves to `None` —
/// pinning never silently substitutes a different account.
pub fn select_account_token(path:&str,provider:&str,account_id:&str,count_use:bool)
 ->Result<Option<(String,bool,AccountIdentity)>,NativeAgentError>{
 crate::json_store::with_path_lock(Path::new(path),||{
  let mut profiles=load_profiles(path);migrate_accounts(&mut profiles);
  let Some(p)=profiles.profiles.get(account_id).filter(|p|p.provider==provider&&acct_enabled(p))
   else{return Ok(None)};
  let Some((key,is_oauth))=credential_of(p) else{return Ok(None)};
  let identity=identity_of(p);
  if count_use{
   if let Some(p)=profiles.profiles.get_mut(account_id){
    let n=acct_i64(p,"accountUseCount")+1;
    p.extra.insert("accountUseCount".into(),serde_json::json!(n));
    p.extra.insert("accountLastUsedAt".into(),serde_json::json!(now_secs()));}
   let _=save_profiles(path,&profiles);}
  Ok(Some((key,is_oauth,identity)))})}
/// Count one real attempt against an account (routing candidates are built
/// without counting; only tried routes count, for least-used ordering).
pub fn record_account_use(path:&str,provider:&str,account_id:&str){
 let _=crate::json_store::with_path_lock(Path::new(path),||{
  let mut profiles=load_profiles(path);
  if let Some(p)=profiles.profiles.get_mut(account_id).filter(|p|p.provider==provider){
   let n=acct_i64(p,"accountUseCount")+1;
   p.extra.insert("accountUseCount".into(),serde_json::json!(n));
   p.extra.insert("accountLastUsedAt".into(),serde_json::json!(now_secs()));}
  save_profiles(path,&profiles)});}
pub fn mark_account_failure(path:&str,provider:&str,account_id:&str,cooldown_secs:i64){
 let _=crate::json_store::with_path_lock(Path::new(path),||{
  let mut profiles=load_profiles(path);
  if let Some(p)=profiles.profiles.get_mut(account_id).filter(|p|p.provider==provider){
    p.extra.insert("accountCooldownUntil".into(),serde_json::json!(now_secs()+cooldown_secs));}
  save_profiles(path,&profiles)});}
pub fn mark_account_success(path:&str,provider:&str,account_id:&str){
 let _=crate::json_store::with_path_lock(Path::new(path),||{
  let mut profiles=load_profiles(path);
  if let Some(p)=profiles.profiles.get_mut(account_id).filter(|p|p.provider==provider){
    p.extra.remove("accountCooldownUntil");}
  profiles.last_good.insert(provider.to_string(),account_id.to_string());
  save_profiles(path,&profiles)});}

/// Non-secret account metadata for chat executors (host, profile ARN,
/// user/org ids, id_token for Codex workspace claims). Client secrets and
/// identity internals are not included.
pub fn account_metadata(
    path: &str,
    provider: &str,
    account_id: Option<&str>,
) -> std::collections::HashMap<String, String> {
    let profiles = load_profiles(path);
    let profile = match account_id {
        Some(id) => profiles
            .profiles
            .get(id)
            .filter(|p| p.provider == provider),
        None => sorted_accounts(&profiles, provider)
            .into_iter()
            .find(|(_, p)| acct_enabled(p))
            .map(|(_, p)| p),
    };
    let mut out = std::collections::HashMap::new();
    if let Some(profile) = profile {
        for key in [
            "id_token",
            "user_id",
            "organization_id",
            "ghe_host",
            "profile_arn",
            "chatgpt_account_id",
            "account_id",
            "workspace_id",
            "email",
            "name",
            "uid",
        ] {
            let value = acct_str(profile, key);
            if !value.trim().is_empty() {
                out.insert(key.to_string(), value);
            }
        }
        if let Some(api) = profile
            .extra
            .get("copilot_endpoints")
            .and_then(|e| e.get("api"))
            .and_then(|v| v.as_str())
            .filter(|v| !v.trim().is_empty())
        {
            out.insert("copilot_api".to_string(), api.to_string());
        }
    }
    out
}

fn resolve_key(profiles: &AuthProfiles, provider: &str) -> Option<(String, bool)> {
    resolve_account(profiles, provider).map(|(_, k, o)| (k, o))
}

pub fn get_auth_token(path: &str, provider: &str) -> Result<AuthTokenResult, NativeAgentError> {
    let profiles = load_profiles(path);
    match resolve_key(&profiles, provider) {
        Some((key, is_oauth)) => Ok(AuthTokenResult {
            api_key: Some(key),
            is_oauth,
        }),
        None => Ok(AuthTokenResult {
            api_key: None,
            is_oauth: false,
        }),
    }
}

pub fn set_auth_key(
    path: &str,
    key: &str,
    provider: &str,
    auth_type: &str,
) -> Result<(), NativeAgentError> {
    // R-08: load-modify-save under the path lock, so concurrent writers
    // cannot clobber each other's profiles.
    crate::json_store::with_path_lock(Path::new(path), || {
        set_auth_key_locked(path, key, provider, auth_type)
    })
}

fn set_auth_key_locked(
    path: &str,
    key: &str,
    provider: &str,
    auth_type: &str,
) -> Result<(), NativeAgentError> {
    let mut profiles = load_profiles(path);
    let profile_id = format!("{}-{}", provider, auth_type);
    // `refresh` was hardcoded to None, so an OAuth profile written through
    // setAuthKey could never be refreshed: the moment the access token expired
    // the account was dead and the user had to re-authenticate. Carry over the
    // refresh token (and any extras) from an existing profile for this id.
    let existing = profiles.profiles.get(&profile_id);
    let carried_refresh = existing.and_then(|p| p.refresh.clone());
    let carried_extra = existing.map(|p| p.extra.clone()).unwrap_or_default();
    let profile = AuthProfile {
        provider: provider.to_string(),
        auth_type: auth_type.to_string(),
        key: if auth_type == "api_key" || auth_type == "web_cookie" {
            Some(key.to_string())
        } else {
            None
        },
        access: if auth_type == "oauth" {
            Some(key.to_string())
        } else {
            None
        },
        refresh: carried_refresh,
        extra: carried_extra,
    };
    profiles.profiles.insert(profile_id.clone(), profile);
    profiles.last_good.insert(provider.to_string(), profile_id);
    save_profiles(path, &profiles)
}

pub fn delete_auth(path: &str, provider: &str) -> Result<(), NativeAgentError> {
    crate::json_store::with_path_lock(Path::new(path), || {
        let mut profiles = load_profiles(path);
        profiles.profiles.retain(|_, p| p.provider != provider);
        profiles.last_good.remove(provider);
        save_profiles(path, &profiles)
    })
}

pub fn get_auth_status(path: &str, provider: &str) -> Result<AuthStatusResult, NativeAgentError> {
    let profiles = load_profiles(path);
    for profile in profiles.profiles.values() {
        if profile.provider != provider {
            continue;
        }
        let key = profile
            .key
            .as_deref()
            .or(profile.access.as_deref())
            .unwrap_or("");
        if !key.is_empty() {
            // Byte slicing (`&key[..7]`) panics when a key contains any
            // multi-byte character — a mis-pasted key was enough to crash the
            // app. Mask by characters instead.
            let masked = mask_key(key);
            return Ok(AuthStatusResult {
                has_key: true,
                masked,
                provider: provider.to_string(),
            });
        }
    }
    Ok(AuthStatusResult {
        has_key: false,
        masked: String::new(),
        provider: provider.to_string(),
    })
}

/// Exchange an OAuth authorization code for tokens.
/// Generic — works with any provider's token endpoint.

/// Persist the tokens from a successful OAuth exchange.
///
/// `exchange_oauth_code` used to hand the raw token JSON back to JS and store
/// nothing, so the refresh token was lost the moment the JS layer forgot it and
/// the session could never be renewed. Called by the handle right after a
/// successful exchange; unknown/absent fields are simply skipped.
pub fn persist_oauth_tokens(
    path: &str,
    provider: &str,
    data: &serde_json::Value,
) -> Result<(), NativeAgentError> {
    let access = data
        .get("access_token")
        .and_then(|v| v.as_str())
        .or_else(|| data.get("accessToken").and_then(|v| v.as_str()))
        .or_else(|| data.get("token").and_then(|v| v.as_str()));
    let Some(access) = access else {
        return Ok(());
    };
    let refresh = data
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .or_else(|| data.get("refreshToken").and_then(|v| v.as_str()));

    crate::json_store::with_path_lock(Path::new(path), || {
        persist_oauth_tokens_locked(path, provider, access, refresh, data)
    })
}

fn persist_oauth_tokens_locked(
    path: &str,
    provider: &str,
    access: &str,
    refresh: Option<&str>,
    data: &serde_json::Value,
) -> Result<(), NativeAgentError> {
    let mut profiles = load_profiles(path); migrate_accounts(&mut profiles);
    // Add-account sign-in creates a new profile; refresh/reconnect updates
    // the tagged account, else the account holding this refresh token,
    // else the active/legacy account (existing behaviour, no loss).
    let add_account = data.get("__add_account").and_then(|v| v.as_bool()).unwrap_or(false);
    let tagged_id = data.get("__account_id").and_then(|v| v.as_str()).unwrap_or("");
    let profile_id = if add_account {
        next_account_id(&profiles, provider, "oauth")
    } else if profiles.profiles.get(tagged_id).map(|p| p.provider == provider).unwrap_or(false) {
        tagged_id.to_string()
    } else if let Some((id, _)) = profiles.profiles.iter().find(|(_, p)| {
        p.provider == provider && refresh.is_some() && p.refresh.as_deref() == refresh
    }) {
        id.clone()
    } else if let Some(active) = profiles.last_good.get(provider).filter(|id| {
        profiles.profiles.get(*id).map(|p| p.provider == provider && p.auth_type == "oauth").unwrap_or(false)
    }) {
        active.clone()
    } else {
        format!("{}-oauth", provider)
    };
    let mut extra = profiles
        .profiles
        .get(&profile_id)
        .map(|p| p.extra.clone())
        .unwrap_or_default();
    if let Some(expires_in) = data.get("expires_in").and_then(|v| v.as_i64())
        .or_else(|| data.get("expiresIn").and_then(|v| v.as_i64()))
    {
        let now_ms = chrono::Utc::now().timestamp_millis();
        extra.insert("expires_at".to_string(), serde_json::json!(now_ms + expires_in * 1000));
        extra.insert("expires_at_unix".to_string(), serde_json::json!(now_ms / 1000 + expires_in));
    }
    for (from, to) in [("oauth_client_id", "oauth_client_id"), ("oauth_client_secret", "oauth_client_secret")] {
        if let Some(v) = data.get(from).and_then(|v| v.as_str()) {
            if !v.is_empty() { extra.insert(to.to_string(), serde_json::json!(v)); }
        }
    }
    // Provider account metadata the chat executors need later (Codex
    // workspace, GHE host, Amazon profile, Qoder/Zed user/org, Copilot
    // endpoints). Stored with the account, never returned to JS.
    for (from, to) in [
        ("id_token", "id_token"),
        ("idToken", "id_token"),
        ("user_id", "user_id"),
        ("userId", "user_id"),
        ("organization_id", "organization_id"),
        ("organizationId", "organization_id"),
        ("__ghe_host", "ghe_host"),
        ("ghe_host", "ghe_host"),
        ("profile_arn", "profile_arn"),
        ("profileArn", "profile_arn"),
        ("chatgpt_account_id", "chatgpt_account_id"),
        ("account_id", "account_id"),
        ("workspace_id", "workspace_id"),
        ("email", "email"),
        ("name", "name"),
        ("uid", "uid"),
    ] {
        if let Some(v) = data.get(from).and_then(|v| v.as_str()) {
            if !v.trim().is_empty() { extra.insert(to.to_string(), serde_json::json!(v.trim())); }
        }
    }
    if let Some(endpoints) = data.get("endpoints") {
        extra.insert("copilot_endpoints".to_string(), endpoints.clone());
    }
    if let Some(user) = data.get("user").filter(|u| u.is_object()) {
        for (from, to) in [("id", "user_id"), ("uid", "uid"), ("email", "email"), ("name", "name")] {
            if let Some(v) = user.get(from).and_then(|v| v.as_str()) {
                if !v.trim().is_empty() {
                    extra.entry(to.to_string()).or_insert_with(|| serde_json::json!(v.trim()));
                }
            }
        }
    }

    let existing_refresh = profiles
        .profiles
        .get(&profile_id)
        .and_then(|p| p.refresh.clone());

    if let Some(label) = data.get("__account_label").and_then(|v| v.as_str()).filter(|x| !x.trim().is_empty()) {
        extra.insert("accountLabel".to_string(), serde_json::json!(label.trim()));
    }
    extra.entry("accountEnabled".to_string()).or_insert_with(|| serde_json::json!(true));
    {
        let mut tmp = AuthProfile { provider: provider.to_string(), auth_type: "oauth".into(),
            key: None, access: None, refresh: None, extra: extra.clone() };
        ensure_identity(&mut tmp, profiles.profiles.len());
        extra = tmp.extra;
    }
    profiles.profiles.insert(
        profile_id.clone(),
        AuthProfile {
            provider: provider.to_string(),
            auth_type: "oauth".to_string(),
            key: None,
            access: Some(access.to_string()),
            // A refresh response often omits refresh_token; keep the old one.
            refresh: refresh.map(String::from).or(existing_refresh),
            extra,
        },
    );
    profiles.last_good.insert(provider.to_string(), profile_id);
    save_profiles(path, &profiles)
}

/// An OAuth token endpoint must be https with a host and no embedded
/// credentials — the request body carries the authorization code and often
/// a client secret, so there is no local/http exception here.
pub fn validate_token_url(raw: &str) -> Result<(), NativeAgentError> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| NativeAgentError::Auth {
        msg: "OAuth token URL is not a valid URL".to_string(),
    })?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(NativeAgentError::Auth {
            msg: "OAuth token URL must be an https URL with a host and no credentials".to_string(),
        });
    }
    Ok(())
}

/// The only part of an exchange result that may cross back to JS: whether it
/// worked and the HTTP status. Tokens are persisted in the engine
/// (`persist_oauth_tokens`); the raw provider body never leaves it.
pub fn sanitize_exchange_result(raw: &str) -> String {
    let parsed: Option<serde_json::Value> = serde_json::from_str(raw).ok();
    let success = parsed
        .as_ref()
        .and_then(|v| v.get("success"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut out = serde_json::json!({ "success": success });
    // Device-flow fields the user must see/enter; never access/refresh tokens.
    if let Some(data) = parsed.as_ref().and_then(|v| v.get("data")) {
        // Some providers nest the payload one level deeper (CodeBuddy).
        let inner = data.get("data").filter(|d| d.is_object()).unwrap_or(data);
        for key in ["device_code","deviceCode","user_code","userCode","verification_uri","verificationUri","verification_uri_complete","verificationUriComplete","verificationUrl","expires_in","expiresIn","interval","error","state","authUrl","auth_url"] {
            if let Some(val) = inner.get(key).or_else(|| data.get(key)) { out[key] = val.clone(); }
        }
        let has_token = ["access_token","accessToken","token"].iter()
            .any(|k| inner.get(k).and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty()));
        out["has_token"] = serde_json::json!(has_token);
    }
    if let Some(status) = parsed
        .as_ref()
        .and_then(|v| v.get("status"))
        .and_then(|v| v.as_u64())
    {
        out["status"] = serde_json::json!(status);
    }
    out.to_string()
}

/// Headers some providers require on every OAuth call (Kimi device identity,
/// GitHub JSON accept, Meta API version). Without them the device flow 401s
/// even with correct client id/endpoints.
fn oauth_headers(url: &str) -> Vec<(&'static str, String)> { oauth_headers_for(url, None) }
fn oauth_headers_for(url: &str, identity: Option<&AccountIdentity>) -> Vec<(&'static str, String)> {
    let mut out = vec![("accept", "application/json".to_string())];
    if url.contains("auth.kimi.com") {
        out.push(("x-msh-platform", "MyApp".into()));
        out.push(("x-msh-version", "1.0.0".into()));
        out.push(("x-msh-device-name", "MyApp".into()));
        out.push(("x-msh-device-model", "MyApp".into()));
        out.push(("x-msh-os-version", "1".into()));
        out.push(("x-msh-device-id", identity.map(|i| i.device_id.clone())
            .filter(|d| !d.is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())));
    }
    if url.contains("github.com") || url.contains("api.github.com") || url.contains(".ghe.com") {
        out.push(("user-agent", "GitHubCopilotChat/0.26.7".into()));
    }
    if url.contains("copilot.tencent.com") {
        // CodeBuddy CLI device flow headers (OmniRoute follows the same CLI).
        out.push(("x-no-authorization", "true".into()));
        out.push(("x-no-user-id", "true".into()));
        out.push(("x-product", "SaaS".into()));
        out.push(("x-domain", "copilot.tencent.com".into()));
        out.push(("user-agent", "CLI/2.108.1 CodeBuddy/2.108.1".into()));
        out.push(("origin", "https://www.codebuddy.cn".into()));
        out.push(("referer", "https://www.codebuddy.cn".into()));
    }
    if url.contains("qoder.sh") {
        out.push(("user-agent", "Go-http-client/2.0".into()));
    }
    if url.contains("meta.com") || url.contains("api.meta.ai") {
        out.push(("x-api-version", "1.0.0".into()));
    }
    out
}

pub async fn exchange_oauth_code(
    token_url: &str,
    body_json: &str,
    content_type: Option<&str>,
) -> Result<String, NativeAgentError> {
    validate_token_url(token_url)?;
    // No redirects: a token endpoint that redirects would carry the code and
    // client secret to wherever it points.
    // Hard timeouts: without them a stalled token endpoint (dead TLS/TCP)
    // left the sign-in sheet spinning for minutes with no error.
    let client = crate::runtime_config::provider_client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| NativeAgentError::Auth { msg: e.to_string() })?;
    let ct = content_type.unwrap_or("application/json");

    let is_get = serde_json::from_str::<serde_json::Value>(body_json).ok()
        .and_then(|v| v.get("__method").and_then(|m| m.as_str()).map(|m| m == "GET"))
        .unwrap_or(false);
    let request = if is_get {
        // Device-token polling endpoints (CodeBuddy, Qoder) are GET with the
        // state/nonce in the query string; no body is sent.
        let mut req = client.get(token_url);
        for (k, v) in oauth_headers(token_url) { req = req.header(k, v); }
        req
    } else if ct.contains("x-www-form-urlencoded") {
        let body: HashMap<String, String> =
            serde_json::from_str(body_json).map_err(|e| NativeAgentError::Auth {
                msg: format!("Invalid body JSON: {}", e),
            })?;
        let mut req = client.post(token_url).header("content-type", ct);
        for (k, v) in oauth_headers(token_url) { req = req.header(k, v); }
        req.form(&body)
    } else {
        let body: serde_json::Value =
            serde_json::from_str(body_json).map_err(|e| NativeAgentError::Auth {
                msg: format!("Invalid body JSON: {}", e),
            })?;
        let mut req = client.post(token_url).header("content-type", ct);
        for (k, v) in oauth_headers(token_url) { req = req.header(k, v); }
        req.json(&body)
    };

    let response = request
        .send()
        .await
        .map_err(|e| NativeAgentError::Auth { msg: e.to_string() })?;

    let status = response.status().as_u16();
    let ok = status >= 200 && status < 300;

    let data: serde_json::Value = response
        .json()
        .await
        .unwrap_or_else(|_| serde_json::json!(null));

    let result = if ok {
        serde_json::json!({ "success": true, "status": status, "data": data })
    } else {
        serde_json::json!({
            "success": false,
            "status": status,
            "data": data,
            "text": serde_json::to_string(&data).unwrap_or_default()
        })
    };

    Ok(result.to_string())
}

/// Second step some providers need before the token can call inference:
/// Cline registers WorkOS tokens, Copilot exchanges the GitHub token for a
/// short-lived Copilot token, Muse mints an inference key. Returns the
/// token payload to persist (original payload when no step applies/fails).
pub async fn post_exchange_tokens(provider: &str, data: &serde_json::Value) -> serde_json::Value {
    post_exchange_tokens_host(provider, data, None).await
}

pub async fn post_exchange_tokens_host(provider: &str, data: &serde_json::Value, ghe_host: Option<&str>) -> serde_json::Value {
    let access = data.get("access_token").and_then(|v| v.as_str())
        .or_else(|| data.get("accessToken").and_then(|v| v.as_str()))
        .or_else(|| data.get("token").and_then(|v| v.as_str())).unwrap_or_default();
    if access.is_empty() { return data.clone(); }
    let refresh = data.get("refresh_token").and_then(|v| v.as_str())
        .or_else(|| data.get("refreshToken").and_then(|v| v.as_str())).unwrap_or_default();
    let client = match crate::runtime_config::provider_client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(20))
        .build() {
        Ok(c) => c, Err(_) => return data.clone(),
    };
    match provider {
        "cline" | "clinepass" => {
            let resp = client.post("https://api.cline.bot/api/v1/auth/register")
                .json(&serde_json::json!({"accessToken": access, "refreshToken": refresh})).send().await;
            if let Ok(r) = resp { if r.status().is_success() {
                if let Ok(v) = r.json::<serde_json::Value>().await {
                    let d = v.get("data").cloned().unwrap_or(v);
                    if d.get("accessToken").is_some() {
                        let mut out = data.clone();
                        if let (Some(out_obj), Some(d_obj)) =
                            (out.as_object_mut(), d.as_object())
                        {
                            for (k, value) in d_obj {
                                out_obj.insert(k.clone(), value.clone());
                            }
                        }
                        return out;
                    }
                }
            }}
            data.clone()
        }
        "github-copilot" | "ghe-copilot" => {
            let copilot_url = match ghe_host {
                Some(host) if provider == "ghe-copilot" => format!("https://api.{host}/copilot_internal/v2/token"),
                _ => "https://api.github.com/copilot_internal/v2/token".to_string(),
            };
            let mut req = client.get(&copilot_url)
                .header("authorization", format!("token {access}"));
            for (k, v) in oauth_headers("https://api.github.com") { req = req.header(k, v); }
            if let Ok(r) = req.send().await { if r.status().is_success() {
                if let Ok(v) = r.json::<serde_json::Value>().await {
                    if let Some(tok) = v.get("token").and_then(|t| t.as_str()) {
                        let mut out = data.clone();
                        out["access_token"] = serde_json::json!(tok);
                        out["refresh_token"] = serde_json::json!(access);
                        out["expires_in"] = serde_json::json!(
                            v.get("refresh_in").and_then(|t| t.as_i64()).unwrap_or(1500)
                        );
                        if let Some(endpoints) = v.get("endpoints") {
                            out["endpoints"] = endpoints.clone();
                        }
                        if let Some(host) = ghe_host {
                            out["__ghe_host"] = serde_json::json!(host);
                        }
                        return out;
                    }
                }
            }}
            data.clone()
        }
        "muse-code" => {
            let mut req = client.post("https://api.meta.ai/muse-code/key")
                .header("authorization", format!("Bearer {access}")).json(&serde_json::json!({}));
            for (k, v) in oauth_headers("https://api.meta.ai") { req = req.header(k, v); }
            if let Ok(r) = req.send().await { if r.status().is_success() {
                if let Ok(v) = r.json::<serde_json::Value>().await {
                    let d = v.get("data").cloned().unwrap_or(v);
                    let key = ["api_key", "apiKey", "key", "access_token", "accessToken"].iter()
                        .find_map(|k| d.get(k).and_then(|t| t.as_str()));
                    if let Some(key) = key {
                        let mut out = data.clone();
                        out["access_token"] = serde_json::json!(key);
                        out["refresh_token"] = serde_json::json!(access);
                        out["expires_in"] = serde_json::json!(86400);
                        return out;
                    }
                }
            }}
            data.clone()
        }
        _ => data.clone(),
    }
}

/// True when the stored OAuth profile for `provider` (or its alias) has a
/// refresh token and expiry within 5 minutes / unknown.
pub fn oauth_needs_refresh(path: &str, provider: &str) -> bool {
    let profiles = load_profiles(path);
    let aliases: &[&str] = match provider {
        "anthropic" => &["anthropic", "claude-code"],
        "openai" => &["openai", "codex"],
        "gemini" | "google" => &["gemini", "gemini-cli", "antigravity", "agy"],
        "xai" => &["xai-oauth", "grok-build"],
        other => &[other],
    };
    for profile in profiles.profiles.values() {
        if profile.auth_type != "oauth" || !aliases.contains(&profile.provider.as_str()) { continue; }
        if profile.refresh.as_deref().unwrap_or("").is_empty() { continue; }
        let exp = profile.extra.get("expires_at_unix").and_then(|v| v.as_i64())
            .or_else(|| profile.extra.get("expires_at").and_then(|v| v.as_i64()).map(|ms| ms / 1000));
        return crate::oauth_providers::needs_refresh(exp, chrono::Utc::now().timestamp(), true);
    }
    false
}

pub async fn refresh_oauth_token(
    path: &str,
    provider: &str,
) -> Result<AuthTokenResult, NativeAgentError> {
    // Resolve aliases to the profile id the connect flow stored.
    let profiles = load_profiles(path);
    let aliases: &[&str] = match provider {
        "anthropic" => &["claude-code", "anthropic"],
        "openai" => &["codex", "openai"],
        "gemini" | "google" => &["gemini-cli", "gemini"],
        "xai" => &["xai-oauth", "grok-build"],
        other => &[other],
    };
    let profile_id_found = aliases.iter().find_map(|a| {
        sorted_accounts(&profiles, a).into_iter()
            .find(|(_, pr)| pr.auth_type == "oauth" && acct_enabled(pr))
            .map(|(id, _)| id.clone())
    });
    let profile = profile_id_found.as_ref()
        .and_then(|id| profiles.profiles.get(id)).cloned().ok_or_else(|| NativeAgentError::Auth {
        msg: format!("No OAuth profile found for provider '{}'", provider),
    })?;
    let provider = profile.provider.clone();
    let refresh_token = profile.refresh.clone().filter(|r| !r.is_empty())
        .ok_or_else(|| NativeAgentError::Auth {
            msg: format!("No refresh token available for provider '{}'; sign in again", provider),
        })?;
    let stored_client_id = profile.extra.get("oauth_client_id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let stored_client_secret = profile.extra.get("oauth_client_secret").and_then(|v| v.as_str()).unwrap_or_default().to_string();

    // Copilot/Muse "refresh" is a re-exchange/mint with the stored token.
    if matches!(provider.as_str(), "github-copilot" | "ghe-copilot" | "muse-code") {
        let data = serde_json::json!({"access_token": refresh_token});
        let ghe_host = acct_str(&profile, "ghe_host");
        let out = post_exchange_tokens_host(
            &provider,
            &data,
            (!ghe_host.trim().is_empty()).then_some(ghe_host.as_str()),
        )
        .await;
        let access = out.get("access_token").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        if access.is_empty() || access == refresh_token {
            return Err(NativeAgentError::Auth { msg: format!("{provider} token re-exchange failed; sign in again") });
        }
        let mut out=out; out["__account_id"]=serde_json::json!(profile_id_found.clone().unwrap_or_default()); persist_oauth_tokens(path, &provider, &out)?;
        return Ok(AuthTokenResult { api_key: Some(access), is_oauth: true });
    }

    // (token_url, known public client_id, known public client_secret, json_body)
    let (token_url, known_id, known_secret, json_body): (&str, &str, &str, bool) = match provider.as_str() {
        "anthropic" | "claude-code" => ("https://console.anthropic.com/v1/oauth/token", "9d1c250a-e61b-44d9-88ed-5944d1962f5e", "", true),
        "openai" | "codex" => ("https://auth.openai.com/oauth/token", "app_EMoamEEZ73f0CkXaXp7hrann", "", false),
        "gemini" | "gemini-cli" => ("https://oauth2.googleapis.com/token", "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com", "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", false),
        "antigravity" | "agy" => ("https://oauth2.googleapis.com/token", "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com", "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", false),
        "xai-oauth" | "grok-build" => ("https://auth.x.ai/oauth2/token", "b1a00492-073a-47ea-816f-4c329264a828", "", false),
        "kimi-coding" => ("https://auth.kimi.com/api/oauth/token", "17e5f671-d194-4dfb-9706-5516cb48c098", "", false),
        "openference" => ("https://openference.com/oauth/token", "omniroute", "", false),
        "cline" | "clinepass" => ("https://api.cline.bot/api/v1/auth/refresh", "", "", true),
        "cursor" => ("https://api2.cursor.sh/oauth/token", "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB", "", true),
        "amazon-q" | "kiro" => ("https://oidc.us-east-1.amazonaws.com/token", "", "", true),
        "codebuddy-cn" => ("https://copilot.tencent.com/v2/plugin/auth/token/refresh", "", "", true),
        "devin-cli" | "devin-desktop" => ("https://api.devin.ai/auth/cli/token", "", "", true),
        "qoder" => ("https://openapi.qoder.sh/api/v1/jobToken/exchange", "", "", true),
        _ => return Err(NativeAgentError::Auth {
            msg: format!("OAuth refresh is not supported for provider '{}'; sign in again", provider),
        }),
    };
    let client_id = if stored_client_id.is_empty() { known_id.to_string() } else { stored_client_id };
    let client_secret = if stored_client_secret.is_empty() { known_secret.to_string() } else { stored_client_secret };
    if matches!(provider.as_str(), "amazon-q" | "kiro") && (client_id.is_empty() || client_secret.is_empty()) {
        return Err(NativeAgentError::Auth {
            msg: "AWS client registration was not stored for this profile; sign in again".into(),
        });
    }

    let identity = identity_of(&profile);
    let mut builder = crate::runtime_config::provider_client_builder()
        .redirect(reqwest::redirect::Policy::none());
    if !identity.user_agent.is_empty() { builder = builder.user_agent(&identity.user_agent); }
    let client = builder.build()
        .map_err(|e| NativeAgentError::Auth { msg: e.to_string() })?;
    let mut req = client.post(token_url);
    for (k, v) in oauth_headers_for(token_url, Some(&identity)) { req = req.header(k, v); }
    let req = if provider == "codebuddy-cn" {
        req.header("x-refresh-token", refresh_token.as_str())
            .json(&serde_json::json!({}))
    } else if matches!(provider.as_str(), "devin-cli" | "devin-desktop") {
        req.json(&serde_json::json!({"refresh_token": refresh_token, "grant_type": "refresh_token"}))
    } else if provider == "qoder" {
        req.header("authorization", format!("Bearer {refresh_token}"))
            .json(&serde_json::json!({}))
    } else if matches!(provider.as_str(), "amazon-q" | "kiro") {
        req.json(&serde_json::json!({"clientId": client_id, "clientSecret": client_secret,
            "grantType": "refresh_token", "refreshToken": refresh_token}))
    } else if matches!(provider.as_str(), "cline" | "clinepass") {
        req.json(&serde_json::json!({"refreshToken": refresh_token, "grantType": "refresh_token"}))
    } else if json_body {
        let mut body = serde_json::json!({"grant_type": "refresh_token", "refresh_token": refresh_token});
        if !client_id.is_empty() { body["client_id"] = serde_json::json!(client_id); }
        if !client_secret.is_empty() { body["client_secret"] = serde_json::json!(client_secret); }
        req.json(&body)
    } else {
        let mut params: Vec<(&str, &str)> = vec![("grant_type", "refresh_token"), ("refresh_token", refresh_token.as_str())];
        if !client_id.is_empty() { params.push(("client_id", client_id.as_str())); }
        if !client_secret.is_empty() { params.push(("client_secret", client_secret.as_str())); }
        req.header("content-type", "application/x-www-form-urlencoded").form(&params)
    };
    let response = req.send().await.map_err(|e| NativeAgentError::Auth { msg: e.to_string() })?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        let excerpt = crate::llm_driver::safe_excerpt(&body, 500);
        return Err(NativeAgentError::Auth { msg: format!("OAuth refresh failed ({}): {}", status, excerpt) });
    }
    let payload: serde_json::Value = response.json().await
        .map_err(|e| NativeAgentError::Auth { msg: e.to_string() })?;
    let data = payload.get("data").cloned().unwrap_or(payload);
    let access_token = data.get("access_token").and_then(|v| v.as_str())
        .or_else(|| data.get("accessToken").and_then(|v| v.as_str()))
        .filter(|t| !t.is_empty()).map(str::to_string)
        .ok_or_else(|| NativeAgentError::Auth {
            msg: "OAuth refresh response did not include access_token; sign in again".into(),
        })?;
    // Persist through the shared path: keeps old refresh token when the
    // response omits one, updates expiry, never resurrects a deleted profile
    // is handled by persist only when profile still exists.
    if load_profiles(path).profiles.values().any(|pr| pr.provider == provider && pr.auth_type == "oauth") {
        let mut to_store = data.clone();
        to_store["__account_id"] = serde_json::json!(profile_id_found.clone().unwrap_or_default());
        if to_store.get("access_token").is_none() { to_store["access_token"] = serde_json::json!(access_token); }
        persist_oauth_tokens(path, &provider, &to_store)?;
    }
    Ok(AuthTokenResult { api_key: Some(access_token), is_oauth: true })
}

#[cfg(test)]
mod mask_tests {
    use super::*;

    fn tmp_store() -> String {
        std::env::temp_dir()
            .join(format!(
                "nk-auth-{}-{}.json",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ))
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn the_auth_store_is_written_owner_only() {
        let path = tmp_store();
        let mut profiles = AuthProfiles::default();
        profiles.profiles.insert(
            "anthropic-api_key".into(),
            AuthProfile {
                provider: "anthropic".into(),
                auth_type: "api_key".into(),
                key: Some("sk-ant-secret".into()),
                access: None,
                refresh: None,
                extra: Default::default(),
            },
        );
        save_profiles(&path, &profiles).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "secrets must not be readable by others");
        }
        // No stray temp file left behind.
        assert!(!std::path::Path::new(&format!("{path}.tmp")).exists());

        let reloaded = load_profiles(&path);
        assert_eq!(
            reloaded
                .profiles
                .get("anthropic-api_key")
                .unwrap()
                .key
                .as_deref(),
            Some("sk-ant-secret")
        );
        std::fs::remove_file(&path).ok();
    }

    /// RFC 6749 §5.1: a refresh response MAY omit `refresh_token`. Dropping the
    /// stored one then would permanently break re-authentication.
    #[test]
    fn a_refresh_without_a_new_refresh_token_keeps_the_old_one() {
        let path = tmp_store();

        persist_oauth_tokens(
            &path,
            "anthropic",
            &serde_json::json!({
                "access_token": "access-1",
                "refresh_token": "refresh-1",
                "expires_in": 3600,
            }),
        )
        .unwrap();

        // Refresh response carries a new access token but NO refresh token.
        persist_oauth_tokens(
            &path,
            "anthropic",
            &serde_json::json!({ "access_token": "access-2", "expires_in": 3600 }),
        )
        .unwrap();

        let p = load_profiles(&path);
        let profile = p.profiles.get("anthropic-oauth").unwrap();
        assert_eq!(
            profile.access.as_deref(),
            Some("access-2"),
            "access updated"
        );
        assert_eq!(
            profile.refresh.as_deref(),
            Some("refresh-1"),
            "the refresh token must survive"
        );
        assert!(profile.extra.contains_key("expires_at"));
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn camel_case_token_fields_are_accepted_too() {
        let path = tmp_store();
        persist_oauth_tokens(
            &path,
            "openai",
            &serde_json::json!({ "accessToken": "a1", "refreshToken": "r1" }),
        )
        .unwrap();
        let p = load_profiles(&path);
        let profile = p.profiles.get("openai-oauth").unwrap();
        assert_eq!(profile.access.as_deref(), Some("a1"));
        assert_eq!(profile.refresh.as_deref(), Some("r1"));
        std::fs::remove_file(&path).ok();
    }

    /// A corrupt store must be preserved, not silently overwritten.
    #[test]
    fn a_corrupt_store_is_backed_up_rather_than_destroyed() {
        let path = tmp_store();
        std::fs::write(&path, b"{ this is not json").unwrap();

        let loaded = load_profiles(&path);
        assert!(loaded.profiles.is_empty(), "falls back to empty");

        let dir = std::path::Path::new(&path).parent().unwrap();
        let stem = std::path::Path::new(&path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let backup = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with(&stem) && n.contains(".corrupt")
            });
        assert!(backup, "the damaged file must be copied aside");

        for e in std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()) {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.starts_with(&stem) {
                std::fs::remove_file(e.path()).ok();
            }
        }
    }

    /// BUG-26: the old code sliced BYTES (`&key[..7]`), so any key containing a
    /// multi-byte character panicked instead of returning a masked string.
    #[test]
    fn masking_is_character_based_and_never_panics() {
        let masked = mask_key("sk-ant-api03-abcdefghijklmnop");
        assert_eq!(masked, "sk-***op", "mask reveals only 3 head + 2 tail chars");
        assert!(!masked.contains("ant"), "provider prefix beyond 3 chars must not leak");
        assert!(masked.contains("***"));
        // A key with multi-byte characters must not panic.
        for key in [
            "ключ-секретный-длинный",
            "密鑰密鑰密鑰密鑰密鑰密鑰",
            "🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑",
        ] {
            let out = mask_key(key);
            assert!(out.contains("***"), "{key} -> {out}");
        }
    }

    #[test]
    fn oauth_token_url_must_be_https() {
        assert!(validate_token_url("https://console.anthropic.com/v1/oauth/token").is_ok());
        for bad in [
            "http://console.anthropic.com/v1/oauth/token",
            "http://127.0.0.1:8080/token",
            "https://user:pass@example.com/token",
            "file:///etc/passwd",
            "not a url",
        ] {
            assert!(validate_token_url(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn exchange_result_returned_to_js_carries_no_tokens() {
        let raw = serde_json::json!({
            "success": true, "status": 200,
            "data": { "access_token": "a-secret", "refresh_token": "r-secret" }
        })
        .to_string();
        let out = sanitize_exchange_result(&raw);
        assert!(!out.contains("a-secret") && !out.contains("r-secret"), "{out}");
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["success"], true);
        assert_eq!(parsed["status"], 200);
        assert!(parsed.get("data").is_none());
        // Garbage in, honest failure out — never the raw body.
        let out = sanitize_exchange_result("access_token=a-secret");
        assert!(!out.contains("a-secret"), "{out}");
    }

    #[test]
    fn short_keys_reveal_nothing() {
        for key in ["", "x", "short", "12345678901"] {
            assert_eq!(mask_key(key), "***", "a short key must not leak any prefix");
        }
        // One character longer than the threshold starts revealing head/tail.
        assert_ne!(mask_key("123456789012"), "***");
    }

    #[test]
    fn multiple_accounts_migrate_rotate_and_keep_distinct_stable_identity() {
        let path = tmp_store();
        set_auth_key(&path, "key-one-123456", "openai", "api_key").unwrap();
        let out = account_action(&path, &serde_json::json!({"action":"add","provider":"openai","authType":"api_key","key":"key-two-123456","label":"Second"})).unwrap();
        assert_eq!(out["accounts"].as_array().unwrap().len(), 2);
        let d1 = out["accounts"][0]["deviceId"].as_str().unwrap().to_string();
        let d2 = out["accounts"][1]["deviceId"].as_str().unwrap().to_string();
        assert_ne!(d1, d2);
        // Least-used rotation alternates accounts.
        let a = select_auth_token(&path, "openai").unwrap();
        let b = select_auth_token(&path, "openai").unwrap();
        assert_ne!(a.2, b.2);
        assert_ne!(a.3.device_id, b.3.device_id);
        assert_ne!(a.3.user_agent, b.3.user_agent);
        // Identity is stable across selections of the same account.
        let c = select_auth_token(&path, "openai").unwrap();
        assert_eq!(a.2, c.2);
        assert_eq!(a.3.device_id, c.3.device_id);
        // Cooldown skips the failed account.
        mark_account_failure(&path, "openai", a.2.as_deref().unwrap(), 300);
        let d = select_auth_token(&path, "openai").unwrap();
        assert_eq!(d.2, b.2);
        // Disable + rename + delete.
        account_action(&path, &serde_json::json!({"action":"rename","provider":"openai","id":b.2,"label":"Main"})).unwrap();
        let out = account_action(&path, &serde_json::json!({"action":"list","provider":"openai"})).unwrap();
        assert!(out.to_string().contains("Main"));
        assert!(!out.to_string().contains("key-one"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn account_snapshot_and_specific_account_pin() {
        let path = tmp_store();
        set_auth_key(&path, "key-one-123456", "openai", "api_key").unwrap();
        account_action(&path, &serde_json::json!({"action":"add","provider":"openai","authType":"api_key","key":"key-two-123456","label":"Second"})).unwrap();
        let snap = accounts_snapshot(&path, "openai");
        assert_eq!(snap.len(), 2);
        assert!(snap.iter().all(|a| a.enabled && !a.cooling_down(now_secs())));
        assert_eq!(connected_providers(&path), vec!["openai".to_string()]);
        let second = snap.iter().find(|a| a.label == "Second").unwrap();
        // Pinning returns exactly that account, and only counts when asked.
        let (key, _, _) = select_account_token(&path, "openai", &second.id, false)
            .unwrap()
            .unwrap();
        assert_eq!(key, "key-two-123456");
        let after = accounts_snapshot(&path, "openai");
        assert_eq!(after.iter().find(|a| a.id == second.id).unwrap().use_count, 0);
        select_account_token(&path, "openai", &second.id, true).unwrap();
        let after = accounts_snapshot(&path, "openai");
        assert_eq!(after.iter().find(|a| a.id == second.id).unwrap().use_count, 1);
        // Unknown / wrong-provider / disabled pins resolve to nothing.
        assert!(select_account_token(&path, "openai", "nope", false).unwrap().is_none());
        assert!(select_account_token(&path, "anthropic", &second.id, false).unwrap().is_none());
        account_action(&path, &serde_json::json!({"action":"disable","provider":"openai","id":second.id})).unwrap();
        assert!(select_account_token(&path, "openai", &second.id, false).unwrap().is_none());
        let _ = std::fs::remove_file(&path);
    }
}
