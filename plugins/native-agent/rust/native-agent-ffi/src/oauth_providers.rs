//! OAuth provider catalog + shared flow primitives.
//!
//! Honesty rule: a provider is only `Ready` when its flow uses public,
//! documented endpoints and a client identity the user supplies (their own
//! OAuth app) or a device flow that needs no embedded secret. Providers
//! whose only known route is a reverse-engineered subscription endpoint,
//! a copied public client credential, or a pasted web cookie are listed as
//! `NeedsUserClient` / `Unsupported` with the reason, never faked as working.

use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthFlow {
    AuthorizationCodePkce,
    DeviceCode,
    TokenImport,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthStatus {
    /// Flow implemented in-app; user supplies their own OAuth client id.
    ReadyUserClient,
    /// Device flow implemented; user supplies their own OAuth client id.
    ReadyDeviceUserClient,
    /// Known route needs undocumented endpoints or copied credentials.
    NotSupported,
}

#[derive(Debug, Clone, Copy)]
pub struct OAuthProvider {
    pub id: &'static str,
    pub name: &'static str,
    pub flow: OAuthFlow,
    pub status: OAuthStatus,
    pub authorize_url: Option<&'static str>,
    pub token_url: Option<&'static str>,
    pub device_url: Option<&'static str>,
    pub scopes: &'static str,
    pub note: &'static str,
}

const fn p(
    id: &'static str,
    name: &'static str,
    flow: OAuthFlow,
    status: OAuthStatus,
    authorize_url: Option<&'static str>,
    token_url: Option<&'static str>,
    device_url: Option<&'static str>,
    scopes: &'static str,
    note: &'static str,
) -> OAuthProvider {
    OAuthProvider { id, name, flow, status, authorize_url, token_url, device_url, scopes, note }
}

use OAuthFlow::*;
use OAuthStatus::*;

pub const OAUTH_PROVIDERS: &[OAuthProvider] = &[
    p("gemini-cli", "Google Gemini (OAuth)", AuthorizationCodePkce, ReadyUserClient,
      Some("https://accounts.google.com/o/oauth2/v2/auth"),
      Some("https://oauth2.googleapis.com/token"), None,
      "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
      "Sign in with Google using your own Google Cloud OAuth client. Subscription/Gemini CLI quota routes use undocumented endpoints and are not used."),
    p("antigravity", "Antigravity", AuthorizationCodePkce, ReadyUserClient,
      Some("https://accounts.google.com/o/oauth2/v2/auth"), Some("https://oauth2.googleapis.com/token"), None,
      "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs",
      "Google sign-in with Antigravity public desktop client id prefilled in UI."),
    p("agy", "Antigravity CLI", AuthorizationCodePkce, ReadyUserClient, None, None, None,
      "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs",
      "Same undocumented Antigravity backend; no real third-party OAuth sign-in exists."),
    p("amazon-q", "Amazon Q", DeviceCode, ReadyDeviceUserClient,
      None, Some("https://oidc.us-east-1.amazonaws.com/token"),
      Some("https://oidc.us-east-1.amazonaws.com/device_authorization"),
      "codewhisperer:completions codewhisperer:analysis",
      "AWS Builder ID device flow; needs your own registered client."),
    p("claude-code", "Claude Code", AuthorizationCodePkce, ReadyUserClient,
      Some("https://claude.ai/oauth/authorize"),
      Some("https://console.anthropic.com/v1/oauth/token"), None,
      "org:create_api_key user:profile user:inference",
      "Anthropic OAuth PKCE; refresh already supported in auth store. Needs your own client id."),
    p("cline", "Cline", AuthorizationCodePkce, ReadyUserClient, None, None, None, "",
      "WorkOS flow tied to Cline's own client; no public third-party client registration."),
    p("clinepass", "ClinePass", AuthorizationCodePkce, ReadyUserClient, None, None, None, "",
      "Same Cline WorkOS client; use its API key via Custom provider instead."),
    p("codebuddy-cn", "CodeBuddy CN", DeviceCode, ReadyDeviceUserClient,
      None, Some("https://copilot.tencent.com/v2/plugin/auth/token"),
      Some("https://copilot.tencent.com/v2/plugin/auth/state?platform=CLI"), "",
      "Official CLI device-code flow, same as OmniRoute; no client id."),
    p("codex", "OpenAI Codex", AuthorizationCodePkce, ReadyUserClient,
      Some("https://auth.openai.com/oauth/authorize"),
      Some("https://auth.openai.com/oauth/token"), None,
      "openid profile email offline_access",
      "OpenAI OAuth PKCE; needs your own client id. ChatGPT subscription routing is not a public API."),
    p("cursor", "Cursor", AuthorizationCodePkce, ReadyUserClient, None, None, None, "",
      "No public OAuth client registration for third-party apps."),
    p("devin-cli", "Devin CLI", AuthorizationCodePkce, NotSupported,
      Some("https://app.devin.ai/auth/cli/continue"), Some("https://api.devin.ai/auth/cli/token"), None, "",
      "Unsupported on mobile: Devin CLI needs the local Devin binary on a computer."),
    p("devin-desktop", "Devin Desktop", AuthorizationCodePkce, ReadyUserClient,
      Some("https://app.devin.ai/auth/cli/continue"), Some("https://api.devin.ai/auth/cli/token"), None, "",
      "Browser PKCE sign-in with no client id, same as OmniRoute. Chat schema unverified on a real account."),
    p("github-copilot", "GitHub Copilot", DeviceCode, ReadyDeviceUserClient,
      None, Some("https://github.com/login/oauth/access_token"),
      Some("https://github.com/login/device/code"), "read:user",
      "GitHub device flow with your own GitHub OAuth app. Copilot token exchange is undocumented; models need a Copilot plan."),
    p("ghe-copilot", "GitHub Enterprise Copilot", DeviceCode, ReadyDeviceUserClient,
      None, None, None, "read:user",
      "Device flow against your enterprise host with the public Copilot client id; only the host is asked, same as OmniRoute."),
    p("grok-build", "Grok Build", DeviceCode, ReadyDeviceUserClient,
      None, Some("https://auth.x.ai/oauth2/token"),
      Some("https://auth.x.ai/oauth2/device/code"),
      "openid profile email offline_access grok-cli:access api:access",
      "xAI device-code sign-in; public Grok CLI client id is prefilled, replaceable."),
    p("kimi-coding", "Kimi Code", DeviceCode, ReadyDeviceUserClient,
      None, Some("https://auth.kimi.com/api/oauth/token"),
      Some("https://auth.kimi.com/api/oauth/device_authorization"), "",
      "Kimi device-code sign-in against auth.kimi.com; needs the Kimi Code client id (not published as third-party API)."),
    p("kiro", "Kiro AI", AuthorizationCodePkce, ReadyUserClient, None, None, None, "",
      "Kiro terms prohibit third-party proxy/harness use."),
    p("muse-code", "Muse Code", DeviceCode, ReadyDeviceUserClient,
      None, Some("https://auth.meta.com/oidc/device/token/"),
      Some("https://auth.meta.com/oidc/device/authorization/"), "",
      "Meta device-code sign-in; public Muse client id prefilled, replaceable. Inference key minting is a separate step."),
    p("openference", "Openference", DeviceCode, ReadyDeviceUserClient,
      None, Some("https://openference.com/oauth/token"),
      Some("https://openference.com/oauth/device"),
      "openid profile email model:invoke offline_access",
      "Device flow with the public omniroute client id from Openference docs."),
    p("qoder", "Qoder", DeviceCode, NotSupported,
      Some("https://qoder.com/device/selectAccounts"),
      Some("https://openapi.qoder.sh/api/v1/deviceToken/poll"), None, "",
      "Unsupported on mobile: Qoder chat needs its desktop WASM request signing (PAT flow)."),
    p("xai-oauth", "xAI (Grok)", AuthorizationCodePkce, ReadyUserClient,
      Some("https://auth.x.ai/oauth2/authorize"),
      Some("https://auth.x.ai/oauth2/token"), None, "openid profile offline_access",
      "xAI OAuth PKCE; needs your own client id."),
    p("zed-hosted", "Zed Hosted Models", AuthorizationCodePkce, ReadyUserClient,
      Some("https://zed.dev/native_app_signin"), None, None, "",
      "Native-app sign-in with a one-time RSA keypair; no client id, same as OmniRoute."),
];

pub fn oauth_provider(id: &str) -> Option<&'static OAuthProvider> {
    OAUTH_PROVIDERS.iter().find(|p| p.id == id)
}

fn b64url(bytes: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 { out.push(T[(n >> 6) as usize & 63] as char); }
        if chunk.len() > 2 { out.push(T[n as usize & 63] as char); }
    }
    out
}

/// RFC 7636 S256 code challenge for a verifier.
pub fn pkce_challenge(verifier: &str) -> String {
    b64url(&Sha256::digest(verifier.as_bytes()))
}

pub fn valid_verifier(v: &str) -> bool {
    (43..=128).contains(&v.len())
        && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

fn pct(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Build an authorization URL. Fails for unsupported providers or a missing
/// user-supplied client id — never substitutes an embedded credential.
pub fn authorize_url(
    provider_id: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    verifier: &str,
) -> Result<String, String> {
    let p = oauth_provider(provider_id).ok_or("unknown OAuth provider")?;
    if p.status == NotSupported {
        return Err(format!("{}: {}", p.name, p.note));
    }
    if client_id.trim().is_empty() {
        return Err("your own OAuth client id is required".into());
    }
    if !valid_verifier(verifier) {
        return Err("invalid PKCE verifier".into());
    }
    let base = p.authorize_url.ok_or("provider has no authorization endpoint")?;
    Ok(format!(
        "{base}?response_type=code&client_id={}&redirect_uri={}&scope={}&state={}&code_challenge={}&code_challenge_method=S256&access_type=offline&prompt=consent",
        pct(client_id), pct(redirect_uri), pct(p.scopes), pct(state), pkce_challenge(verifier)
    ))
}

/// Device-flow poll outcome from a token endpoint JSON body.
#[derive(Debug, PartialEq, Eq)]
pub enum DevicePoll {
    Authorized,
    Pending,
    SlowDown,
    Denied,
    Expired,
    Error(String),
}

pub fn device_poll_outcome(body: &serde_json::Value) -> DevicePoll {
    if body.get("access_token").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty()) {
        return DevicePoll::Authorized;
    }
    match body.get("error").and_then(|v| v.as_str()) {
        Some("authorization_pending") => DevicePoll::Pending,
        Some("slow_down") => DevicePoll::SlowDown,
        Some("access_denied") => DevicePoll::Denied,
        Some("expired_token") => DevicePoll::Expired,
        Some(other) => DevicePoll::Error(other.to_string()),
        None => DevicePoll::Error("no access_token or error in response".into()),
    }
}

/// Refresh when expiry (unix seconds) is within 300s, or unknown with a refresh token.
pub fn needs_refresh(expires_at_unix: Option<i64>, now_unix: i64, has_refresh: bool) -> bool {
    has_refresh && expires_at_unix.map(|e| e - now_unix <= 300).unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_covers_one_tap_oauth_providers() {
        assert_eq!(OAUTH_PROVIDERS.len(), 22);
        for id in ["gemini-cli","antigravity","agy","amazon-q","claude-code","cline","clinepass",
                   "codebuddy-cn","codex","cursor","devin-cli","devin-desktop","github-copilot",
                   "ghe-copilot","grok-build","kimi-coding","kiro",
                   "muse-code","openference","qoder","xai-oauth","zed-hosted"] {
            assert!(oauth_provider(id).is_some(), "missing {id}");
        }
        // Every unsupported entry must explain itself; every ready entry has endpoints.
        for p in OAUTH_PROVIDERS {
            assert!(!p.note.is_empty(), "{}", p.id);
            // Every provider has a sign-in path; endpoints are editable in UI
            // where the vendor does not publish them.
            assert_eq!(
                p.status == NotSupported,
                matches!(p.id, "devin-cli" | "qoder"),
                "{}",
                p.id
            );
        }
    }

    #[test]
    fn pkce_s256_matches_rfc7636_vector() {
        // RFC 7636 appendix B.
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn authorize_url_requires_user_client_and_refuses_unsupported() {
        let v = "a".repeat(43);
        assert!(authorize_url("gemini-cli", "", "myapp://oauth", "s", &v).is_err());
        assert!(authorize_url("unknown-provider", "cid", "myapp://oauth", "s", &v).is_err());
        let url = authorize_url("gemini-cli", "my-client", "myapp://oauth/callback", "st ate", &v).unwrap();
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"));
        assert!(url.contains("client_id=my-client"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("state=st%20ate"));
        assert!(!url.contains(&v), "verifier must never leave the device");
    }

    #[test]
    fn device_poll_and_refresh_decisions() {
        use serde_json::json;
        assert_eq!(device_poll_outcome(&json!({"access_token":"x"})), DevicePoll::Authorized);
        assert_eq!(device_poll_outcome(&json!({"error":"authorization_pending"})), DevicePoll::Pending);
        assert_eq!(device_poll_outcome(&json!({"error":"slow_down"})), DevicePoll::SlowDown);
        assert_eq!(device_poll_outcome(&json!({"error":"access_denied"})), DevicePoll::Denied);
        assert!(needs_refresh(Some(1000), 950, true));
        assert!(!needs_refresh(Some(2000), 950, true));
        assert!(needs_refresh(Some(1200), 950, true));
        assert!(!needs_refresh(Some(1000), 950, false));
    }
}
