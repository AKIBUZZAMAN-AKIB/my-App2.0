//! Web-cookie provider catalog (OmniRoute web-cookie category, provider
//! reference generated 2026-12-05, read 2026-12-21).
//!
//! Honesty rule: `ExecutorReady` only where this app actually implements
//! the web protocol (DeepSeek Web incl. native PoW, plus the executors
//! in `web_cookie_exec.rs`). Every other entry
//! stores the user-pasted session credential in the engine key store and
//! is marked `CredentialOnly` — connecting saves the credential, it does
//! not fake a working chat route. Using a web session outside the site
//! may violate the provider terms and can get the account flagged/banned;
//! the UI shows that warning before saving.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebCookieStatus { ExecutorReady, CredentialOnly }

#[derive(Debug, Clone, Copy)]
pub struct WebCookieProvider {
    pub id: &'static str,
    pub name: &'static str,
    pub site: &'static str,
    pub credential_label: &'static str,
    pub how_to_get: &'static str,
    pub status: WebCookieStatus,
}

use WebCookieStatus::*;

const fn w(id:&'static str,name:&'static str,site:&'static str,label:&'static str,how:&'static str,status:WebCookieStatus)->WebCookieProvider{WebCookieProvider{id,name,site,credential_label:label,how_to_get:how,status}}

pub const WEB_COOKIE_PROVIDERS: &[WebCookieProvider] = &[
    w("adapta-web","Adapta.org (Adapta One Web)","https://agent.adapta.one","__client cookie","DevTools > Application > Cookies > .clerk.agent.adapta.one: copy the __client value.",CredentialOnly),
    w("adobe-firefly","Adobe Firefly (Image/Video)","https://firefly.adobe.com","IMS Bearer token","firefly.adobe.com signed in > F12 > Network > firefly-3p.ff.adobe.io request > Authorization: copy token after 'Bearer '. Cookie-only mints a guest token.",CredentialOnly),
    w("blackbox-web","Blackbox Web (Subscription)","https://app.blackbox.ai","session cookie","Copy __Secure-authjs.session-token value or the full Cookie header from app.blackbox.ai.",ExecutorReady),
    w("chatgpt-web","ChatGPT Web (Clean Room)","https://chatgpt.com","storage-state JSON","Paste Playwright-compatible storage-state JSON exported from a logged-in chatgpt.com browser context. Cookie headers alone are not accepted by OmniRoute.",CredentialOnly),
    w("chatgpt-web-codex","ChatGPT Web (Codex)","https://chatgpt.com","full Cookie header","Paste the full ChatGPT Cookie header from a logged-in chatgpt.com request.",CredentialOnly),
    w("chatplayground","ChatPlayground","https://web.chatplayground.ai","Clerk session token / cookies","Paste Clerk session token or full cookie export containing __client and __session from web.chatplayground.ai.",CredentialOnly),
    w("claude-web","Claude Web","https://claude.ai","sessionKey cookie","DevTools > Application > Cookies > claude.ai: copy the sessionKey value.",ExecutorReady),
    w("conol-web","Conol (Experimental)","https://conol.ai","full Cookie header","Paste full Cookie header from conol.ai; __Secure-better-auth.session_token is required.",CredentialOnly),
    w("copilot-m365-web","Microsoft 365 Copilot","https://m365.cloud.microsoft","Chathub session credential","Sign in at m365.cloud.microsoft/chat; capture the Chathub WebSocket access_token and account path from DevTools > Network > WS.",CredentialOnly),
    w("copilot-web","Microsoft Copilot Web","https://copilot.microsoft.com","access_token","Copy access_token from an authenticated copilot.microsoft.com request (DevTools > Network > Authorization), or export a HAR while logged in.",CredentialOnly),
    w("deepseek-web","DeepSeek Web","https://chat.deepseek.com","userToken","chat.deepseek.com logged in > DevTools > Application > Local Storage > https://chat.deepseek.com > userToken. Full JSON or raw value both work.",ExecutorReady),
    w("doubao-web","Dola Web (ByteDance)","https://www.dola.com","full Cookie header","Paste full Cookie header from www.dola.com including sessionid, ttwid and s_v_web_id.",CredentialOnly),
    w("gemini-web","Gemini Web (Free)","https://gemini.google.com","cookie header / __Secure-1PSID","Paste full cookie header, __Secure-1PSID value, or JSON cookie export from gemini.google.com; include __Secure-1PSIDTS/__Secure-1PSIDCC when available.",ExecutorReady),
    w("grok-web","Grok Web (Subscription)","https://grok.com","sso + sso-rw cookies","Paste full grok.com cookie line including both sso and sso-rw; sso alone is rejected by anti-bot.",CredentialOnly),
    w("huggingchat","HuggingChat (Free)","https://huggingface.co/chat","full Cookie header","Paste full Cookie header from huggingface.co/chat including hf-chat.",ExecutorReady),
    w("hyperagent","HyperAgent (Experimental)","https://hyperagent.com","full Cookie header","Paste full Cookie header from hyperagent.com (DevTools > Network > any request > Cookie).",CredentialOnly),
    w("inner-ai","Inner.ai (Subscription)","https://app.innerai.com","token cookie + email","DevTools > Application > Cookies > .innerai.com: copy token value, append a space and your Inner.ai login email.",CredentialOnly),
    w("kimi-web","Kimi Web","https://www.kimi.ai","access_token","Paste access_token from www.kimi.ai DevTools > Application > Local Storage; legacy kimi-auth cookie also accepted.",ExecutorReady),
    w("lmarena","Arena (Free)","https://arena.ai","full Cookie header","Paste full Cookie header from arena.ai including arena-auth-prod-v1.0/.1 and cf_clearance when present.",CredentialOnly),
    w("maxai","MaxAI","https://www.maxai.co","access token","Sign in once (email code or browser) to mint a MaxAI access token, then paste it.",CredentialOnly),
    w("muse-spark-web","Muse Spark Web (Meta AI)","https://www.meta.ai","ecto_1_sess + ecto1 token","Paste ecto_1_sess cookie AND ecto1:... WS auth token from meta.ai (DevTools > Network > WS > clippy Authorization).",CredentialOnly),
    w("notion-web","Notion AI Web (Experimental)","https://www.notion.so","token_v2 value","Paste only token_v2 cookie VALUE from app.notion.com, not token_v2= or full header.",ExecutorReady),
    w("notrack-web","NoTrack Web (Free)","https://notrack.ai","full Cookie header","Log in to notrack.ai, paste full Cookie header containing uid, si_usr_id, si_ses_id.",CredentialOnly),
    w("perplexity-web","Perplexity Web (Pro/Max)","https://www.perplexity.ai","session cookie header","Paste Perplexity session cookie header (__Secure-pplx.session. and pplx.session-id) or legacy __Secure-next-auth.session-token.",ExecutorReady),
    w("poe-web","Poe Web (Subscription)","https://poe.com","p-b cookie","DevTools > Application > Cookies > poe.com: copy p-b value.",CredentialOnly),
    w("promptql","PromptQL (Experimental)","https://prompt.ql.app","Bearer token","Copy Bearer token from prompt.ql.app DevTools > Network > graphql > Authorization (token only).",CredentialOnly),
    w("syntx","SYNTX.ai (Experimental)","https://syntx.ai","Bearer token","Copy Authorization Bearer token from syntx.ai DevTools > Network > api.syntx.ai.",CredentialOnly),
    w("t3-web","t3.chat (Pro/Free)","https://t3.chat","convex-session-id + Cookie","Copy convex-session-id from t3.chat Local Storage plus Cookie header from any request; paste both.",ExecutorReady),
    w("tencent-aistudio-web","Tencent AI Studio (Free)","https://aistudio.tencent.ai","Cookie header","Log in to aistudio.tencent.ai, copy any request Cookie header containing session tokens.",CredentialOnly),
    w("tinycms-web","TinyCMS Web (Free/Sub)","https://site.tinycms.xyz","app-config-uuid","site.tinycms.xyz > DevTools > Application > Local Storage: copy app-config-uuid (starts with R).",CredentialOnly),
    w("twinmind","Twinmind (Experimental)","https://app.twinmind.com","stsTokenManager JSON","Paste stsTokenManager JSON from app.twinmind.com IndexedDB (accessToken + refreshToken).",CredentialOnly),
    w("uc","UC (uncensored.com)","https://uncensored.com","session credential","Sign in once with email code to bootstrap a UC subscription session, then paste the session credential.",CredentialOnly),
    w("v0-vercel-web","v0 Vercel Web (Code Gen)","https://v0.dev","session cookie","Paste session cookie from v0.dev (DevTools > Application > Cookies).",CredentialOnly),
    w("venice-web","Venice Web (Privacy)","https://venice.ai","__client cookie","Paste __client cookie value from .clerk.venice.ai (DevTools > Application > Cookies).",ExecutorReady),
    w("yuanbao-web","Tencent Yuanbao (Free)","https://yuanbao.tencent.com","full Cookie header","Paste full Cookie header from yuanbao.tencent.com containing hy_user and hy_token.",CredentialOnly),
    w("zai-web","Z.ai Web","https://chat.z.ai","token (Local Storage)","Copy token value from chat.z.ai DevTools > Application > Local Storage. Do not copy cookies.",CredentialOnly),
    w("zenmux-free","ZenMux Free (Web)","https://zenmux.ai","full Cookie header","Login at zenmux.ai, export all cookies and paste full Cookie header; refresh about every 30 days.",CredentialOnly),
];

pub fn web_cookie_provider(id:&str)->Option<&'static WebCookieProvider>{WEB_COOKIE_PROVIDERS.iter().find(|p|p.id==id)}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn catalog_covers_omniroute_web_cookie_providers(){
        assert_eq!(WEB_COOKIE_PROVIDERS.len(),37);
        for id in ["deepseek-web","chatgpt-web","claude-web","gemini-web","grok-web","kimi-web","lmarena","zai-web","muse-spark-web","blackbox-web","doubao-web"]{assert!(web_cookie_provider(id).is_some(),"missing {id}");}
        for p in WEB_COOKIE_PROVIDERS{assert!(!p.how_to_get.is_empty()&&p.site.starts_with("https://"),"{}",p.id);}
        // Only providers with a real executor may claim ready.
        let mut ready:Vec<_>=WEB_COOKIE_PROVIDERS.iter().filter(|p|p.status==ExecutorReady).map(|p|p.id).collect();
        ready.sort();
        assert_eq!(ready,vec!["blackbox-web","claude-web","deepseek-web","gemini-web","huggingchat","kimi-web","notion-web","perplexity-web","t3-web","venice-web"]);
        for id in ready{assert!(id=="deepseek-web"||crate::web_cookie_exec::is_executor_ready(id),"{id} ready in catalog but no executor");}
    }
}
