//! Web-cookie provider catalog: only providers with a real chat
//! executor in this app are listed (DeepSeek Web incl. native PoW,
//! plus the executors in `web_cookie_exec.rs`). Providers without a
//! working chat route are not listed at all. Using a web session
//! outside the site may violate the provider terms and can get the
//! account flagged/banned; the UI shows that warning before saving.
//! Credentials saved earlier for since-removed providers stay in the
//! key store untouched and are simply no longer shown or used.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebCookieStatus { ExecutorReady }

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
    w("blackbox-web","Blackbox Web (Subscription)","https://app.blackbox.ai","session cookie","Copy __Secure-authjs.session-token value or the full Cookie header from app.blackbox.ai.",ExecutorReady),
    w("claude-web","Claude Web","https://claude.ai","sessionKey cookie","DevTools > Application > Cookies > claude.ai: copy the sessionKey value.",ExecutorReady),
    w("deepseek-web","DeepSeek Web","https://chat.deepseek.com","userToken","chat.deepseek.com logged in > DevTools > Application > Local Storage > https://chat.deepseek.com > userToken. Full JSON or raw value both work.",ExecutorReady),
    w("gemini-web","Gemini Web (Free)","https://gemini.google.com","cookie header / __Secure-1PSID","Paste full cookie header, __Secure-1PSID value, or JSON cookie export from gemini.google.com; include __Secure-1PSIDTS/__Secure-1PSIDCC when available.",ExecutorReady),
    w("huggingchat","HuggingChat (Free)","https://huggingface.co/chat","full Cookie header","Paste full Cookie header from huggingface.co/chat including hf-chat.",ExecutorReady),
    w("kimi-web","Kimi Web","https://www.kimi.ai","access_token","Paste access_token from www.kimi.ai DevTools > Application > Local Storage; legacy kimi-auth cookie also accepted.",ExecutorReady),
    w("notion-web","Notion AI Web (Experimental)","https://www.notion.so","token_v2 value","Paste only token_v2 cookie VALUE from app.notion.com, not token_v2= or full header.",ExecutorReady),
    w("perplexity-web","Perplexity Web (Pro/Max)","https://www.perplexity.ai","session cookie header","Paste Perplexity session cookie header (__Secure-pplx.session. and pplx.session-id) or legacy __Secure-next-auth.session-token.",ExecutorReady),
    w("t3-web","t3.chat (Pro/Free)","https://t3.chat","convex-session-id + Cookie","Copy convex-session-id from t3.chat Local Storage plus Cookie header from any request; paste both.",ExecutorReady),
    w("venice-web","Venice Web (Privacy)","https://venice.ai","__client cookie","Paste __client cookie value from .clerk.venice.ai (DevTools > Application > Cookies).",ExecutorReady),
];

pub fn web_cookie_provider(id:&str)->Option<&'static WebCookieProvider>{WEB_COOKIE_PROVIDERS.iter().find(|p|p.id==id)}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn catalog_lists_only_chat_ready_providers(){
        assert_eq!(WEB_COOKIE_PROVIDERS.len(),10);
        for id in ["deepseek-web","claude-web","gemini-web","kimi-web","blackbox-web","huggingchat","notion-web","perplexity-web","t3-web","venice-web"]{assert!(web_cookie_provider(id).is_some(),"missing {id}");}
        for p in WEB_COOKIE_PROVIDERS{assert!(!p.how_to_get.is_empty()&&p.site.starts_with("https://"),"{}",p.id);}
        // Every listed provider has a real executor.
        let mut ready:Vec<_>=WEB_COOKIE_PROVIDERS.iter().filter(|p|p.status==ExecutorReady).map(|p|p.id).collect();
        ready.sort();
        assert_eq!(ready,vec!["blackbox-web","claude-web","deepseek-web","gemini-web","huggingchat","kimi-web","notion-web","perplexity-web","t3-web","venice-web"]);
        for id in ready{assert!(id=="deepseek-web"||crate::web_cookie_exec::is_executor_ready(id),"{id} ready in catalog but no executor");}
    }
}
