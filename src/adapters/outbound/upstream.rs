//! [`UpstreamConnector`] over HTTP: per-account `reqwest` clients that know
//! how to authenticate against each provider format, refresh OAuth tokens,
//! and read subscription usage.

use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use futures_util::StreamExt as _;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::domain::account::{AuthEntry, AuthMap, OAuthTokens};
use crate::domain::config::{Config, OAuthProvider, Provider, ProviderFormat};
use crate::domain::oauth::{now_ms, OAuthError, REFRESH_LEASE_MS, REFRESH_LEEWAY_MS};
use crate::domain::sse::StreamError;
use crate::domain::stats::{AccountUsage, UsageWindow};
use crate::ports::{
    Account, ClientHints, CredentialStore, OAuthClient, UpstreamAccount, UpstreamConnector,
    UpstreamError, UpstreamRequest, UpstreamResponse,
};

const ANTHROPIC_VERSION: &str = "2023-06-01";

/// User-Agent sent to a cloaked provider that pins none of its own.
const UNCLOAK_USER_AGENT: &str = "opencode/2.1.0";

#[derive(Debug, PartialEq, Eq)]
struct DiscoveredModel {
    id: String,
    context_window: Option<u64>,
}

fn positive_tokens(value: &Value) -> Option<u64> {
    value.as_u64().filter(|tokens| *tokens > 0)
}

/// Client version sent to the Codex `/models` endpoint, which hides models
/// newer than the client. High on purpose so every model is listed.
const CODEX_CLIENT_VERSION: &str = "99.0.0";

/// Add the Antigravity agent envelope fields to a Code Assist body
/// (`CLIProxyAPI` `geminiToAntigravityDocForAuth`). Safety settings are
/// dropped: Antigravity rejects them.
fn antigravity_envelope(body: &mut Value, session_id: &str) {
    // Without a client session, key on the first user turn (as CLIProxyAPI
    // does): one shared id lets conversations evict each other's cache.
    let session = if session_id.is_empty() {
        let first = body
            .pointer("/request/contents")
            .and_then(Value::as_array)
            .and_then(|c| c.iter().find(|m| m["role"] == "user"))
            .map_or_default(|m| m["parts"].to_string());
        let digest = Sha256::digest(first.as_bytes());
        format!(
            "local-proxy-{:x}",
            u64::from_be_bytes(digest[..8].try_into().unwrap_or_default())
        )
    } else {
        session_id.to_string()
    };
    // Stable per session, like Antigravity's cascade/trajectory ids.
    let derive = |salt: &str| {
        let digest = Sha256::digest(format!("{salt}\0{session}").as_bytes());
        let mut bytes = [0_u8; 16];
        bytes.copy_from_slice(&digest[..16]);
        uuid::Builder::from_random_bytes(bytes)
            .into_uuid()
            .to_string()
    };
    let claude = body["model"]
        .as_str()
        .is_some_and(|m| m.starts_with("claude"));
    let cascade = derive("cascade");
    let trajectory = derive("trajectory");
    let Some(request) = body.get_mut("request").and_then(Value::as_object_mut) else {
        return;
    };
    let step = request
        .get("contents")
        .and_then(Value::as_array)
        .map_or(0, |c| {
            c.iter()
                .filter(|m| m["role"] == "user")
                .count()
                .saturating_sub(1)
        });
    request.remove("safetySettings");
    if let Some(system) = request.get_mut("systemInstruction") {
        system["role"] = json!("user");
    }
    // Tools keep `parametersJsonSchema`: `parameters` is Google's OpenAPI
    // subset and rejects Claude Code's `$schema`/`exclusiveMinimum`.
    // Antigravity's Claude models need the output cap (above any thinking
    // budget) and validated tool calls; Gemini models take neither.
    if claude {
        if let Some(config) = request
            .get_mut("toolConfig")
            .and_then(|t| t.get_mut("functionCallingConfig"))
        {
            if config["mode"] != "NONE" {
                config["mode"] = json!("VALIDATED");
            }
        } else if request.contains_key("tools") {
            request.insert(
                "toolConfig".into(),
                json!({"functionCallingConfig": {"mode": "VALIDATED"}}),
            );
        }
    }
    if let Some(generation) = request
        .get_mut("generationConfig")
        .and_then(Value::as_object_mut)
    {
        if !claude {
            generation.remove("maxOutputTokens");
        }
        if generation
            .get("thinkingConfig")
            .and_then(Value::as_object)
            .is_some_and(|t| t.len() == 1)
        {
            generation.remove("thinkingConfig");
        }
    }
    // ponytail: no `model_enum` label (needs the discovery response kept per
    // model); add it if Google starts requiring it.
    request.insert(
        "labels".into(),
        json!({
            "cascade_id": cascade,
            "last_step_index": step.to_string(),
            "request_id": format!("{trajectory}-{step}"),
            "root_cascade_id": cascade,
            "trajectory_id": trajectory,
            "used_claude": claude.to_string(),
            "used_claude_conservative": "false",
            "used_non_gemini_model": claude.to_string(),
        }),
    );
    request.insert("sessionId".into(), json!(session));
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    body["userAgent"] = json!("antigravity");
    body["requestType"] = json!("agent");
    body["requestId"] = json!(format!(
        "agent/{cascade}/{millis}/{trajectory}/{}",
        step + 1
    ));
}

/// Model ids (the keys of `models`) from Antigravity `fetchAvailableModels`.
fn available_models(body: &Value) -> Vec<DiscoveredModel> {
    let mut ids: Vec<String> = body
        .get("models")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|m| m.keys().cloned())
        .collect();
    ids.sort_unstable();
    ids.into_iter()
        .map(|id| DiscoveredModel {
            id,
            context_window: None,
        })
        .collect()
}

/// Distinct `modelId`s from a Code Assist `retrieveUserQuota` response.
fn quota_models(body: &Value) -> Vec<DiscoveredModel> {
    let mut ids: Vec<String> = body
        .get("buckets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|b| b.get("modelId")?.as_str().map(str::to_string))
        .collect();
    ids.sort_unstable();
    ids.dedup();
    ids.into_iter()
        .map(|id| DiscoveredModel {
            id,
            context_window: None,
        })
        .collect()
}

fn discovered_models(body: &Value) -> Vec<DiscoveredModel> {
    // `data[].id` for OpenAI/Anthropic; `models[].slug` for the Codex backend.
    body["data"]
        .as_array()
        .or_else(|| body["models"].as_array())
        .into_iter()
        .flatten()
        .filter(|model| model["visibility"].as_str() != Some("hide"))
        .filter_map(|model| {
            let id = model["id"]
                .as_str()
                .or_else(|| model["slug"].as_str())?
                .to_string();
            let context_window = [
                "/top_provider/context_length",
                "/context_length",
                "/context_window",
                "/max_input_tokens",
                "/limit/context",
            ]
            .iter()
            .find_map(|path| model.pointer(path).and_then(positive_tokens));
            Some(DiscoveredModel { id, context_window })
        })
        .collect()
}

fn catalog_context(catalog: &Value, provider: &str, model: &str) -> Option<u64> {
    // These are provider aliases, not a list of models or context sizes.
    let provider = match provider {
        "zen" => "opencode",
        "claude" => "anthropic",
        "chatgpt" => "openai",
        other => other,
    };
    catalog
        .get(provider)?
        .get("models")?
        .get(model)?
        .get("limit")?
        .get("context")
        .and_then(positive_tokens)
}

async fn context_catalog() -> Value {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(std::time::Instant, Value)>>> =
        std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((at, value)) = guard.as_ref() {
            if at.elapsed() < Duration::from_secs(3600) {
                return value.clone();
            }
        }
    }
    let result = reqwest::Client::new()
        .get("https://models.dev/api.json")
        .timeout(Duration::from_secs(5))
        .send()
        .await;
    let value = match result {
        Ok(response) if response.status().is_success() => response.json::<Value>().await.ok(),
        _ => None,
    };
    if let Ok(mut guard) = cache.lock() {
        if let Some(value) = value {
            *guard = Some((std::time::Instant::now(), value.clone()));
            return value;
        }
        if let Some((_, value)) = guard.as_ref() {
            return value.clone();
        }
    }
    tracing::warn!(target: crate::LOG_TARGET, "context catalog unavailable; models without upstream context metadata keep their original IDs");
    Value::Null
}

/// How a provider's usage endpoint authenticates.
#[derive(Clone, Copy, PartialEq, Eq)]
enum UsageAuth {
    /// An OAuth access token (subscription providers).
    OAuth,
    /// The stored API key (e.g. `OpenCode` Go).
    ApiKey,
}

fn usage_endpoint(provider: &str) -> Option<(&'static str, UsageAuth)> {
    match provider {
        "chatgpt" => Some((
            "https://chatgpt.com/backend-api/wham/usage",
            UsageAuth::OAuth,
        )),
        "claude" => Some((
            "https://api.anthropic.com/api/oauth/usage",
            UsageAuth::OAuth,
        )),
        "opencode-go" => Some((
            "https://opencode.ai/inference/go/v1/usage",
            UsageAuth::ApiKey,
        )),
        _ => None,
    }
}

/// Builds [`ProviderClient`]s; refreshed OAuth tokens are persisted through
/// the injected credential store.
#[derive(Clone)]
pub struct HttpUpstreamConnector {
    credentials: Arc<dyn CredentialStore>,
    oauth: Arc<dyn OAuthClient>,
}

impl HttpUpstreamConnector {
    /// A connector persisting refreshed tokens to `credentials`.
    #[must_use]
    pub fn new(credentials: Arc<dyn CredentialStore>, oauth: Arc<dyn OAuthClient>) -> Self {
        Self { credentials, oauth }
    }

    /// A concrete client for a named account of `provider`.
    ///
    /// # Errors
    ///
    /// Returns [`UpstreamError::ClientBuild`] if the HTTP client cannot be created.
    pub fn client(
        &self,
        provider: &Provider,
        alias: &str,
        passthrough: bool,
        auth: Option<AuthEntry>,
    ) -> Result<ProviderClient, UpstreamError> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_mins(10))
            .build()
            .map_err(|e| UpstreamError::ClientBuild {
                message: e.to_string(),
            })?;
        let oauth_state = match (&auth, &provider.oauth) {
            (Some(AuthEntry::OAuth(tokens)), Some(config)) => {
                Some(Arc::new(tokio::sync::Mutex::new(OAuthState {
                    tokens: tokens.clone(),
                    config: config.clone(),
                    dead_refresh: None,
                })))
            }
            _ => None,
        };
        let (oauth_headers, identity) = provider.oauth.as_ref().map_or_else(
            || (std::collections::HashMap::new(), None),
            |c| (c.headers.clone(), c.identity.clone()),
        );
        Ok(ProviderClient {
            name: provider.name.clone(),
            alias: alias.to_string(),
            base_url: provider.base_url.trim_end_matches('/').to_string(),
            format: provider.format,
            auth,
            oauth_state,
            oauth_headers,
            identity,
            account_header: provider
                .oauth
                .as_ref()
                .and_then(|c| c.account_id_header.clone()),
            passthrough,
            headers: provider.headers.clone(),
            session_header: provider.session_header.clone(),
            code_assist: provider.code_assist,
            http,
            credentials: self.credentials.clone(),
            oauth: self.oauth.clone(),
        })
    }
}

impl UpstreamConnector for HttpUpstreamConnector {
    fn connect(
        &self,
        provider: &Provider,
        alias: &str,
        passthrough: bool,
        credential: Option<AuthEntry>,
    ) -> Result<Account, UpstreamError> {
        Ok(Arc::new(self.client(
            provider,
            alias,
            passthrough,
            credential,
        )?))
    }

    fn discover_models(&self, config: &mut Config, accounts: &AuthMap) {
        let targets: Vec<(usize, ProviderClient, Vec<String>)> = config
            .providers
            .iter()
            .enumerate()
            .filter_map(|(i, p)| {
                // Any usable account can answer the models query; sort for a
                // deterministic pick across runs.
                let entries = accounts.get(&p.name)?;
                let mut aliases: Vec<_> = entries.iter().collect();
                aliases.sort_unstable_by(|a, b| a.0.cmp(b.0));
                let (alias, entry) = aliases.into_iter().find(|(_, entry)| entry.usable())?;
                let client = self.client(p, alias, false, Some(entry.clone())).ok()?;
                Some((i, client, p.models.clone()))
            })
            .collect();
        if targets.is_empty() {
            return;
        }
        // Runs on its own thread and runtime, so it is safe to call from
        // inside an async context.
        let found = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()?;
            Some(rt.block_on(async move {
                let mut found = futures_util::future::join_all(targets.into_iter().map(
                    |(i, c, configured)| async move {
                        let models = if configured.is_empty() {
                            c.list_models().await
                        } else {
                            configured
                                .into_iter()
                                .map(|id| DiscoveredModel {
                                    id,
                                    context_window: None,
                                })
                                .collect()
                        };
                        (i, c.name, c.base_url.starts_with("https://"), models)
                    },
                ))
                .await;
                // Fetch once per batch. Local model servers use their own
                // metadata and do not cause public catalog requests.
                if found.iter().any(|(_, _, remote, models)| {
                    *remote && models.iter().any(|m| m.context_window.is_none())
                }) {
                    let catalog = context_catalog().await;
                    for (_, name, remote, models) in &mut found {
                        if *remote {
                            for model in models {
                                if model.context_window.is_none() {
                                    model.context_window =
                                        catalog_context(&catalog, name, &model.id);
                                }
                            }
                        }
                    }
                }
                found
                    .into_iter()
                    .map(|(i, _, _, models)| (i, models))
                    .collect::<Vec<_>>()
            }))
        })
        .join()
        .ok()
        .flatten()
        .unwrap_or_default();
        for (i, models) in found {
            let provider = &mut config.providers[i];
            provider.models = models.iter().map(|model| model.id.clone()).collect();
            for model in models {
                if let Some(tokens) = model.context_window {
                    provider.context_windows.entry(model.id).or_insert(tokens);
                }
            }
        }
    }
}

/// Mutable OAuth state shared by every clone of a provider's client: the token
/// bundle plus the recipe needed to refresh it.
#[derive(Debug)]
struct OAuthState {
    tokens: OAuthTokens,
    config: OAuthProvider,
    /// A refresh token the server rejected; not retried.
    dead_refresh: Option<String>,
}

fn expiring(tokens: &OAuthTokens) -> bool {
    tokens.expires <= now_ms() + REFRESH_LEEWAY_MS
}

#[derive(Deserialize)]
struct ChatGptUsageResponse {
    rate_limit: Option<ChatGptRateLimit>,
}

#[derive(Deserialize)]
struct ChatGptRateLimit {
    primary_window: Option<ChatGptWindow>,
    secondary_window: Option<ChatGptWindow>,
}

#[derive(Deserialize)]
struct ChatGptWindow {
    used_percent: Option<f64>,
    limit_window_seconds: Option<u64>,
    reset_at: Option<i64>,
}

#[derive(Deserialize)]
struct ClaudeUsageResponse {
    five_hour: Option<ClaudeWindow>,
    seven_day: Option<ClaudeWindow>,
    extra_usage: Option<ClaudeExtraUsage>,
}

#[derive(Deserialize)]
struct ClaudeWindow {
    utilization: f64,
    resets_at: Option<String>,
}

#[derive(Deserialize)]
struct ClaudeExtraUsage {
    utilization: Option<f64>,
    resets_at: Option<String>,
}

type UsageWindows = (
    Option<UsageWindow>,
    Option<UsageWindow>,
    Option<UsageWindow>,
);

fn parse_chatgpt_usage(body: &Value) -> Option<UsageWindows> {
    let response: ChatGptUsageResponse = serde_json::from_value(body.clone()).ok()?;
    let mut windows = (None, None, None);
    let rate_limit = response.rate_limit?;
    for window in [rate_limit.primary_window, rate_limit.secondary_window]
        .into_iter()
        .flatten()
    {
        let (Some(utilization), Some(seconds)) = (window.used_percent, window.limit_window_seconds)
        else {
            continue;
        };
        let quota = UsageWindow {
            utilization,
            resets_at: window.reset_at.map(|timestamp| timestamp.to_string()),
        };
        match seconds {
            18_000 => windows.0 = Some(quota),
            604_800 => windows.1 = Some(quota),
            2_592_000 => windows.2 = Some(quota),
            _ => {}
        }
    }
    (windows.0.is_some() || windows.1.is_some() || windows.2.is_some()).then_some(windows)
}

/// Usage meters from opencode's `/v1/usage`: `rolling` (5-hour),
/// `weekly` and `monthly`, each a `percent` of its limit.
fn parse_opencode_usage(body: &Value) -> Option<UsageWindows> {
    let usage = body.get("usage")?;
    let meter = |name: &str| {
        usage.get(name).and_then(|meter| {
            meter
                .get("percent")
                .and_then(Value::as_f64)
                .map(|utilization| UsageWindow {
                    utilization,
                    resets_at: meter
                        .get("resetsAt")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                })
        })
    };
    let windows = (meter("rolling"), meter("weekly"), meter("monthly"));
    (windows.0.is_some() || windows.1.is_some() || windows.2.is_some()).then_some(windows)
}

fn parse_claude_usage(body: &Value) -> Option<UsageWindows> {
    let response: ClaudeUsageResponse = serde_json::from_value(body.clone()).ok()?;
    let five_hour = response.five_hour.map(|window| UsageWindow {
        utilization: window.utilization,
        resets_at: window.resets_at,
    });
    let seven_day = response.seven_day.map(|window| UsageWindow {
        utilization: window.utilization,
        resets_at: window.resets_at,
    });
    let monthly = response.extra_usage.and_then(|usage| {
        usage.utilization.map(|utilization| UsageWindow {
            utilization,
            resets_at: usage.resets_at,
        })
    });
    (five_hour.is_some() || seven_day.is_some() || monthly.is_some())
        .then_some((five_hour, seven_day, monthly))
}

/// Subscription quota percents `(5h, weekly)` from response headers: `ChatGPT`
/// (Codex) reports percents, Claude subscriptions (OAuth) 0..1 fractions.
fn rate_limits_from(headers: &HeaderMap) -> Option<(f64, f64)> {
    let pct = |h: &str| {
        headers
            .get(h)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<f64>().ok())
    };
    let codex = pct("x-codex-primary-used-percent").zip(pct("x-codex-secondary-used-percent"));
    let claude = pct("anthropic-ratelimit-unified-5h-utilization")
        .zip(pct("anthropic-ratelimit-unified-7d-utilization"))
        .map(|(h5, week)| (h5 * 100.0, week * 100.0));
    codex.or(claude)
}

/// Adapt a `reqwest` response into the port's unread response.
fn into_upstream(resp: reqwest::Response) -> UpstreamResponse {
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    UpstreamResponse {
        status: resp.status().as_u16(),
        content_type,
        rate_limits: rate_limits_from(resp.headers()),
        body: Box::pin(
            resp.bytes_stream()
                .map(|chunk| chunk.map_err(|e| StreamError(e.to_string()))),
        ),
    }
}

/// A per-account HTTP client that knows how to authenticate against the
/// upstream (Anthropic or `OpenAI`) and honors the passthrough-keys policy.
#[derive(Clone)]
pub struct ProviderClient {
    name: String,
    alias: String,
    base_url: String,
    format: ProviderFormat,
    auth: Option<AuthEntry>,
    oauth_state: Option<Arc<tokio::sync::Mutex<OAuthState>>>,
    oauth_headers: std::collections::HashMap<String, String>,
    identity: Option<String>,
    account_header: Option<String>,
    passthrough: bool,
    headers: std::collections::HashMap<String, String>,
    session_header: Option<String>,
    code_assist: crate::domain::config::CodeAssistClient,
    http: reqwest::Client,
    credentials: Arc<dyn CredentialStore>,
    oauth: Arc<dyn OAuthClient>,
}

impl std::fmt::Debug for ProviderClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderClient")
            .field("name", &self.name)
            .field("alias", &self.alias)
            .field("base_url", &self.base_url)
            .field("format", &self.format)
            .finish_non_exhaustive()
    }
}

impl UpstreamAccount for ProviderClient {
    fn provider(&self) -> &str {
        &self.name
    }

    fn alias(&self) -> &str {
        &self.alias
    }

    fn has_credentials(&self) -> bool {
        self.auth.as_ref().is_some_and(AuthEntry::usable)
    }

    fn has_usage_endpoint(&self) -> bool {
        usage_endpoint(&self.name).is_some()
    }

    fn send(
        &self,
        request: UpstreamRequest,
    ) -> BoxFuture<'_, Result<UpstreamResponse, UpstreamError>> {
        Box::pin(self.post(request))
    }

    fn fetch_usage(&self) -> BoxFuture<'_, Result<Option<AccountUsage>, UpstreamError>> {
        Box::pin(async move {
            let Some((url, auth)) = usage_endpoint(&self.name) else {
                return Ok(None);
            };
            self.fetch_usage_at(url, auth).await.map(Some)
        })
    }
}

impl ProviderClient {
    /// Fetch a provider's usage meters, authenticated with an OAuth token or
    /// the stored API key as `auth` says.
    async fn fetch_usage_at(
        &self,
        url: &str,
        auth: UsageAuth,
    ) -> Result<AccountUsage, UpstreamError> {
        let mut headers = HeaderMap::new();
        match auth {
            UsageAuth::OAuth => {
                let Some(access) = self.oauth_access().await else {
                    return Err(UpstreamError::UsageRequiresOAuth {
                        provider: self.name.clone(),
                    });
                };
                headers.insert(
                    AUTHORIZATION,
                    Self::header_value(&format!("Bearer {access}"))?,
                );
                self.insert_oauth_headers(&mut headers);
                if let (Some(name), Some(account)) =
                    (&self.account_header, self.oauth_account().await)
                {
                    let name = reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(
                        |error| UpstreamError::InvalidHeader {
                            detail: error.to_string(),
                        },
                    )?;
                    headers.insert(name, Self::header_value(&account)?);
                }
            }
            UsageAuth::ApiKey => {
                let Some(key) = self.configured_key() else {
                    return Err(UpstreamError::UsageRequiresOAuth {
                        provider: self.name.clone(),
                    });
                };
                headers.insert(AUTHORIZATION, Self::header_value(&format!("Bearer {key}"))?);
            }
        }
        for (name, value) in &self.headers {
            let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value),
            ) else {
                continue;
            };
            headers.insert(name, value);
        }

        let response = self
            .http
            .get(url)
            .headers(headers)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|source| UpstreamError::Request {
                url: url.to_string(),
                message: source.to_string(),
            })?;
        if !response.status().is_success() {
            return Err(UpstreamError::UsageStatus {
                provider: self.name.clone(),
                status: response.status().as_u16(),
            });
        }
        let body = response
            .json::<Value>()
            .await
            .map_err(|source| UpstreamError::Request {
                url: url.to_string(),
                message: source.to_string(),
            })?;
        let windows = match self.name.as_str() {
            "chatgpt" => parse_chatgpt_usage(&body),
            "claude" => parse_claude_usage(&body),
            "opencode-go" => parse_opencode_usage(&body),
            _ => None,
        }
        .ok_or_else(|| UpstreamError::UsageData {
            provider: self.name.clone(),
        })?;
        let fetched_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_secs().cast_signed());
        Ok(AccountUsage {
            provider: self.name.clone(),
            alias: self.alias.clone(),
            five_hour: windows.0,
            seven_day: windows.1,
            monthly: windows.2,
            fetched_at,
        })
    }

    /// Default endpoint path for this provider's format.
    #[must_use]
    pub const fn default_path(&self) -> &'static str {
        match self.format {
            ProviderFormat::Anthropic => "/v1/messages",
            ProviderFormat::Openai => "/v1/chat/completions",
            ProviderFormat::OpenaiResponses => "/responses",
            ProviderFormat::Gemini => "/v1internal:streamGenerateContent?alt=sse",
        }
    }

    fn configured_key(&self) -> Option<String> {
        self.auth
            .as_ref()
            .and_then(AuthEntry::api_key)
            .filter(|k| !k.is_empty())
            .map(str::to_string)
    }

    fn effective_key(&self, client_key: Option<&str>) -> Option<String> {
        if self.passthrough {
            if let Some(key) = client_key.filter(|k| !k.is_empty()) {
                return Some(key.to_string());
            }
        }
        self.configured_key()
    }

    /// Current OAuth access token, refreshing first when it is at or inside
    /// [`REFRESH_LEEWAY_MS`] of expiry. Refresh tokens rotate, so spending one
    /// twice kills the account: the per-client mutex serializes this process,
    /// and a lease in the credential store serializes every process (and every
    /// client rebuilt for the same account). A refresh token the server
    /// rejected with `invalid_grant` is not retried; reconnecting replaces it.
    async fn oauth_access(&self) -> Option<String> {
        let Some(state) = &self.oauth_state else {
            return self
                .auth
                .as_ref()
                .and_then(AuthEntry::oauth)
                .map(|t| t.access.clone())
                .filter(|a| !a.is_empty());
        };
        let mut guard = state.lock().await;
        if expiring(&guard.tokens) {
            self.adopt_stored(&mut guard);
        }
        if expiring(&guard.tokens) && guard.dead_refresh.as_ref() != Some(&guard.tokens.refresh) {
            self.refresh_leased(&mut guard).await;
        }
        let access = guard.tokens.access.clone();
        drop(guard);
        (!access.is_empty()).then_some(access)
    }

    /// Adopt the stored tokens when another client already rotated ours.
    fn adopt_stored(&self, state: &mut OAuthState) {
        if let Ok(Some(AuthEntry::OAuth(stored))) = self.credentials.get(&self.name, &self.alias) {
            if stored.refresh != state.tokens.refresh {
                state.tokens = stored;
            }
        }
    }

    /// Refresh under the store lease: wait while another holder refreshes and
    /// adopt its result; refresh only if the tokens still expire once leased.
    async fn refresh_leased(&self, state: &mut OAuthState) {
        let holder = format!("{}-{:p}", std::process::id(), std::ptr::from_ref(&*state));
        let deadline = now_ms() + REFRESH_LEASE_MS;
        // ponytail: 250ms polling; fine for a few processes per store.
        loop {
            match self
                .credentials
                .lease_refresh(&self.name, &self.alias, &holder, REFRESH_LEASE_MS)
            {
                Ok(false) if now_ms() < deadline => {}
                // Leased, or store unavailable / stuck lease: refresh anyway.
                _ => break,
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
            self.adopt_stored(state);
            if !expiring(&state.tokens) {
                return;
            }
        }
        self.adopt_stored(state);
        if expiring(&state.tokens) {
            self.refresh_now(state).await;
        }
        let _ = self
            .credentials
            .release_refresh(&self.name, &self.alias, &holder);
    }

    async fn refresh_now(&self, state: &mut OAuthState) {
        tracing::info!(target: crate::LOG_TARGET, provider = %self.name, alias = %self.alias, "refreshing oauth token");
        match self.oauth.refresh(&state.config, &state.tokens).await {
            Ok(fresh) => {
                let used = state.tokens.refresh.clone();
                state.tokens =
                    match self
                        .credentials
                        .swap_oauth(&self.name, &self.alias, &used, &fresh)
                    {
                        Ok(None) => fresh,
                        Ok(Some(stored)) => stored,
                        Err(e) => {
                            tracing::warn!(
                                target: crate::LOG_TARGET,
                                provider = %self.name,
                                alias = %self.alias,
                                error = %e,
                                "failed to persist refreshed oauth token"
                            );
                            fresh
                        }
                    };
            }
            Err(e) => {
                let dead = matches!(&e, OAuthError::Request { detail, .. } if detail.contains("invalid_grant"));
                if dead {
                    state.dead_refresh = Some(state.tokens.refresh.clone());
                }
                tracing::warn!(
                    target: crate::LOG_TARGET,
                    provider = %self.name,
                    alias = %self.alias,
                    error = %e,
                    "oauth refresh failed; using current token{}",
                    if dead { "; reconnect with `local-proxy connect <provider> --oauth`" } else { "" }
                );
            }
        }
    }

    /// Account id stored with the OAuth tokens, for `oauth.account_id_header`.
    async fn oauth_account(&self) -> Option<String> {
        match &self.oauth_state {
            Some(state) => state.lock().await.tokens.account_id.clone(),
            None => self
                .auth
                .as_ref()
                .and_then(AuthEntry::oauth)?
                .account_id
                .clone(),
        }
    }

    /// The Code Assist project for this account: the stored account id, else
    /// `loadCodeAssist` (onboarding to the default tier on first use). Kept in
    /// the OAuth state, so it is persisted with the next token refresh.
    async fn code_assist_project(&self, access: &str) -> Option<String> {
        if let Some(project) = self.oauth_account().await {
            return Some(project);
        }
        let antigravity = self.code_assist == crate::domain::config::CodeAssistClient::Antigravity;
        let metadata = if antigravity {
            serde_json::json!({"ideType": "ANTIGRAVITY"})
        } else {
            serde_json::json!({
                "ideType": "IDE_UNSPECIFIED",
                "platform": "PLATFORM_UNSPECIFIED",
                "pluginType": "GEMINI",
            })
        };
        let call = |method: &str, body: Value| self.code_assist_post(method, access, &body);
        let loaded: Value = call("loadCodeAssist", serde_json::json!({"metadata": metadata}))
            .await
            .ok()?
            .json()
            .await
            .ok()?;
        // A bare id, or `{id}` on some tiers.
        let mut project = loaded.get("cloudaicompanionProject").and_then(|p| {
            p.as_str()
                .or_else(|| p.get("id")?.as_str())
                .map(str::to_string)
        });
        if project.is_none() || loaded.get("currentTier").is_none() {
            let tier = loaded
                .get("allowedTiers")
                .and_then(Value::as_array)
                .and_then(|tiers| {
                    tiers
                        .iter()
                        .find(|t| t.get("isDefault").and_then(Value::as_bool) == Some(true))
                })
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("free-tier")
                .to_string();
            // ponytail: fixed 10 x 2s poll of the onboarding operation; make
            // it configurable if real onboarding ever takes longer.
            for _ in 0..10 {
                let body = if antigravity {
                    serde_json::json!({"tier_id": tier, "metadata": {
                        "ide_type": "ANTIGRAVITY",
                        "ide_name": "antigravity",
                    }})
                } else {
                    serde_json::json!({"tierId": tier, "metadata": metadata})
                };
                let op: Value = call("onboardUser", body).await.ok()?.json().await.ok()?;
                if op.get("done").and_then(Value::as_bool) == Some(true) {
                    project = op
                        .pointer("/response/cloudaicompanionProject/id")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or(project);
                    break;
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
        let project = project?;
        if let Some(state) = &self.oauth_state {
            state.lock().await.tokens.account_id = Some(project.clone());
        }
        Some(project)
    }

    /// POST a Code Assist `v1internal` method with the provider's headers
    /// (Antigravity is identified by its `User-Agent`).
    fn code_assist_post(
        &self,
        method: &str,
        access: &str,
        body: &Value,
    ) -> impl std::future::Future<Output = reqwest::Result<reqwest::Response>> {
        let req = self
            .http
            .post(format!("{}/v1internal:{method}", self.base_url))
            .bearer_auth(access)
            .json(body)
            .timeout(Duration::from_secs(30));
        self.oauth_headers
            .iter()
            .chain(&self.headers)
            .fold(req, |r, (k, v)| r.header(k.as_str(), v.as_str()))
            .send()
    }

    /// Model IDs the account can call: Antigravity's `fetchAvailableModels`,
    /// else Gemini CLI's `retrieveUserQuota` buckets. Empty on any failure.
    async fn code_assist_models(&self, access: &str) -> Vec<DiscoveredModel> {
        let Some(project) = self.code_assist_project(access).await else {
            return Vec::new();
        };
        let method = if self.code_assist == crate::domain::config::CodeAssistClient::Antigravity {
            "fetchAvailableModels"
        } else {
            "retrieveUserQuota"
        };
        let body: Value = match self
            .code_assist_post(method, access, &serde_json::json!({ "project": project }))
            .await
        {
            Ok(resp) if resp.status().is_success() => resp.json().await.unwrap_or(Value::Null),
            Ok(resp) => {
                tracing::warn!(target: crate::LOG_TARGET, provider = %self.name, status = %resp.status(), "model discovery failed");
                return Vec::new();
            }
            Err(e) => {
                tracing::warn!(target: crate::LOG_TARGET, provider = %self.name, error = %e, "model discovery failed");
                return Vec::new();
            }
        };
        if self.code_assist == crate::domain::config::CodeAssistClient::Antigravity {
            available_models(&body)
        } else {
            quota_models(&body)
        }
    }

    /// Insert the provider's OAuth-only headers (beta flags, app identity).
    fn insert_oauth_headers(&self, headers: &mut HeaderMap) {
        for (name, value) in &self.oauth_headers {
            let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value),
            ) else {
                continue;
            };
            headers.insert(name, value);
        }
    }

    fn header_value(raw: &str) -> Result<HeaderValue, UpstreamError> {
        HeaderValue::from_str(raw).map_err(|e| UpstreamError::InvalidHeader {
            detail: format!("{raw:?}: {e}"),
        })
    }

    /// POST the request body to the provider's chat endpoint with this
    /// account's credentials and headers.
    #[allow(clippy::too_many_lines)]
    async fn post(&self, request: UpstreamRequest) -> Result<UpstreamResponse, UpstreamError> {
        let UpstreamRequest {
            mut body,
            path,
            client_key,
            session_id,
            hints,
        } = request;
        let is_oauth = matches!(self.auth, Some(AuthEntry::OAuth(_)));
        let oauth_access = if is_oauth {
            self.oauth_access().await
        } else {
            None
        };
        let key = self.effective_key(client_key.as_deref());
        if oauth_access.is_none() && key.is_none() {
            return Err(UpstreamError::MissingApiKey {
                provider: self.name.clone(),
            });
        }
        let url = format!(
            "{}{}",
            self.base_url,
            path.as_deref().unwrap_or_else(|| self.default_path())
        );
        tracing::debug!(
            target: crate::LOG_TARGET,
            provider = %self.name,
            url = %url,
            has_key = key.is_some() || oauth_access.is_some(),
            oauth = oauth_access.is_some(),
            "sending upstream request"
        );

        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Some(access) = &oauth_access {
            headers.insert(
                AUTHORIZATION,
                Self::header_value(&format!("Bearer {access}"))?,
            );
            if self.format == ProviderFormat::Anthropic {
                headers.insert(
                    "anthropic-version",
                    HeaderValue::from_static(ANTHROPIC_VERSION),
                );
            }
            self.insert_oauth_headers(&mut headers);
            if let (Some(name), Some(account)) = (&self.account_header, self.oauth_account().await)
            {
                headers.insert(
                    reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(|e| {
                        UpstreamError::InvalidHeader {
                            detail: e.to_string(),
                        }
                    })?,
                    Self::header_value(&account)?,
                );
            }
            if self.format == ProviderFormat::Gemini {
                if let Some(project) = self.code_assist_project(access).await {
                    body["project"] = Value::String(project);
                }
                if self.code_assist == crate::domain::config::CodeAssistClient::Antigravity {
                    antigravity_envelope(&mut body, &session_id);
                    headers.insert(
                        reqwest::header::ACCEPT,
                        HeaderValue::from_static("text/event-stream"),
                    );
                }
            }
            if self.format == ProviderFormat::Anthropic {
                if let Some(identity) = &self.identity {
                    inject_identity(&mut body, identity);
                }
            }
        } else if let Some(key) = key {
            match self.format {
                ProviderFormat::Anthropic => {
                    headers.insert("x-api-key", Self::header_value(&key)?);
                    headers.insert(
                        "anthropic-version",
                        HeaderValue::from_static(ANTHROPIC_VERSION),
                    );
                }
                ProviderFormat::Openai | ProviderFormat::OpenaiResponses => {
                    headers.insert(AUTHORIZATION, Self::header_value(&format!("Bearer {key}"))?);
                }
                ProviderFormat::Gemini => {
                    headers.insert("x-goog-api-key", Self::header_value(&key)?);
                }
            }
        }
        if let Some(name) = &self.session_header {
            // Clients without a session id share one stable id per process.
            let session = if session_id.is_empty() {
                format!("local-proxy-{}", std::process::id())
            } else {
                session_id.clone()
            };
            if let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(&session),
            ) {
                headers.insert(name, value);
            }
        }
        // Provider-configured static headers override the format/auth defaults.
        for (name, value) in &self.headers {
            let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value),
            ) else {
                continue;
            };
            headers.insert(name, value);
        }
        // Providers that impersonate Claude Code on purpose (`oauth.identity`)
        // and the native API keep the client's identity; everything else must
        // not look like Claude Code.
        let cloaks = self.identity.is_none()
            && !crate::domain::config::is_native_anthropic(self.format, &self.base_url);
        apply_hints(&mut headers, &hints, self.format, cloaks)?;

        tracing::debug!(
            target: crate::LOG_TARGET,
            provider = %self.name,
            body_bytes = body.to_string().len(),
            "sending upstream request body"
        );

        // Debug aid: write every upstream body to `LOCAL_PROXY_DUMP_DIR`.
        if let Some(dir) = std::env::var_os("LOCAL_PROXY_DUMP_DIR") {
            let ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis());
            let path = std::path::Path::new(&dir).join(format!("{}-{ms}.json", self.name));
            if let Err(e) = std::fs::write(&path, body.to_string()) {
                tracing::warn!(target: crate::LOG_TARGET, error = %e, "body dump failed");
            }
        }

        let resp = self
            .http
            .post(&url)
            .headers(headers)
            .json(&body)
            .send()
            .await
            .map_err(|source| UpstreamError::Request {
                url,
                message: source.to_string(),
            })?;
        Ok(into_upstream(resp))
    }

    /// Model IDs from the upstream's `GET /v1/models` (both `OpenAI` and
    /// Anthropic return `{"data": [{"id": ...}]}`). Empty on any failure.
    async fn list_models(&self) -> Vec<DiscoveredModel> {
        let is_oauth = matches!(self.auth, Some(AuthEntry::OAuth(_)));
        let oauth_access = if is_oauth {
            self.oauth_access().await
        } else {
            None
        };
        let api_key = self.configured_key();
        if oauth_access.is_none() && api_key.is_none() {
            return Vec::new();
        }
        // Code Assist has no models listing; the account's quota buckets name
        // the models its tier (free, Google AI Pro/Ultra) can call.
        if self.format == ProviderFormat::Gemini {
            if let Some(access) = oauth_access {
                return self.code_assist_models(&access).await;
            }
        }
        // The ChatGPT (Codex) backend has no `/v1/models`; its catalog lives at
        // `/models` and filters by client version.
        let url = if is_oauth && self.format == ProviderFormat::OpenaiResponses {
            format!(
                "{}/models?client_version={CODEX_CLIENT_VERSION}",
                self.base_url
            )
        } else {
            format!("{}/v1/models", self.base_url)
        };
        let mut req = self.http.get(&url);
        if let Some(access) = oauth_access {
            req = req.header(AUTHORIZATION, format!("Bearer {access}"));
        } else if let Some(key) = api_key {
            req = match self.format {
                ProviderFormat::Anthropic => req.header("x-api-key", key),
                ProviderFormat::Openai | ProviderFormat::OpenaiResponses => req.bearer_auth(key),
                ProviderFormat::Gemini => req.header("x-goog-api-key", key),
            };
        }
        if self.format == ProviderFormat::Anthropic {
            req = req
                .header("anthropic-version", ANTHROPIC_VERSION)
                .query(&[("limit", "1000")]);
        }
        for (k, v) in &self.oauth_headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let req = self
            .headers
            .iter()
            .fold(req, |r, (k, v)| r.header(k.as_str(), v.as_str()));
        let body = match req.timeout(Duration::from_secs(10)).send().await {
            Ok(resp) if resp.status().is_success() => {
                resp.json::<Value>().await.unwrap_or(Value::Null)
            }
            Ok(resp) => {
                tracing::warn!(target: crate::LOG_TARGET, provider = %self.name, status = %resp.status(), "model discovery failed");
                return Vec::new();
            }
            Err(e) => {
                tracing::warn!(target: crate::LOG_TARGET, provider = %self.name, error = %e, "model discovery failed");
                return Vec::new();
            }
        };
        discovered_models(&body)
    }
}

/// Forward the client headers worth forwarding.
///
/// Anthropic gates models on the Claude Code client version it reads from
/// `User-Agent`, so the real client's replaces a stale catalog one.
/// Prompt-cache betas (e.g. `extended-cache-ttl` for `ttl: "1h"` blocks) live
/// in the client's `anthropic-beta` and are merged into ours.
///
/// When `cloaks`, the request must not look like Claude Code: a pinned
/// `User-Agent` that is not itself `claude-cli/` wins (Antigravity's backend
/// gates on that fingerprint), otherwise the client's `claude-cli/` UA becomes
/// [`UNCLOAK_USER_AGENT`], and `claude-code-*` betas are dropped.
fn apply_hints(
    headers: &mut HeaderMap,
    hints: &ClientHints,
    format: ProviderFormat,
    cloaks: bool,
) -> Result<(), UpstreamError> {
    if let Some(ua) = hints
        .user_agent
        .as_deref()
        .filter(|u| u.starts_with("claude-cli/"))
    {
        let pinned = cloaks
            && headers
                .get(USER_AGENT)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|u| !u.starts_with("claude-cli/"));
        if !pinned {
            let ua = if cloaks { UNCLOAK_USER_AGENT } else { ua };
            if let Ok(value) = HeaderValue::from_str(ua) {
                headers.insert(USER_AGENT, value);
            }
        }
    }
    if format == ProviderFormat::Anthropic {
        let ours = headers.get("anthropic-beta").and_then(|v| v.to_str().ok());
        if let Some(merged) = merge_betas(ours, hints.anthropic_beta.as_deref()) {
            let merged = if cloaks {
                without_client_betas(&merged)
            } else {
                Some(merged)
            };
            match merged {
                Some(value) => {
                    headers.insert("anthropic-beta", ProviderClient::header_value(&value)?);
                }
                None => {
                    headers.remove("anthropic-beta");
                }
            }
        }
    }
    Ok(())
}

/// Drop the beta flags that name the client. `None` when nothing is left.
fn without_client_betas(list: &str) -> Option<String> {
    let kept: Vec<&str> = list
        .split(',')
        .map(str::trim)
        .filter(|beta| !beta.is_empty() && !beta.starts_with("claude-code-"))
        .collect();
    (!kept.is_empty()).then(|| kept.join(","))
}

/// Union of two comma-separated `anthropic-beta` lists, ours first, deduplicated.
fn merge_betas(ours: Option<&str>, client: Option<&str>) -> Option<String> {
    let client = client?;
    let mut out: Vec<&str> = Vec::new();
    for beta in ours.unwrap_or("").split(',').chain(client.split(',')) {
        let beta = beta.trim();
        if !beta.is_empty() && !out.contains(&beta) {
            out.push(beta);
        }
    }
    Some(out.join(","))
}

/// Ensure `identity` leads the `system` blocks (after Claude Code's billing
/// block, when present), preserving the caller's prompt after it. Anthropic rejects OAuth-authenticated requests on
/// all models except Haiku when the request does not lead with this exact
/// block, so it is prepended verbatim and never merged with other text.
/// Claude Code's per-request billing block; the upstream expects it first.
use crate::domain::ir::BILLING_PREFIX;

fn inject_identity(body: &mut Value, identity: &str) {
    // A Thread continuation must repeat the client's system verbatim (the
    // upstream rejects it with thread_fingerprint_mismatch otherwise).
    if body["thread"]["type"] == "continue" {
        return;
    }
    let block = json!({"type": "text", "text": identity});
    match body.get_mut("system") {
        None => body["system"] = Value::Array(vec![block]),
        Some(Value::String(text)) if text == identity => {}
        Some(Value::String(text)) => {
            let original = json!({"type": "text", "text": text.clone()});
            body["system"] = Value::Array(vec![block, original]);
        }
        Some(Value::Array(blocks)) => {
            // Claude Code leads with its per-request billing block, then the
            // identity; prepending again would push that volatile block into
            // the cached prefix and miss the cache on every turn.
            let present = blocks
                .iter()
                .any(|b| b.get("text").and_then(Value::as_str) == Some(identity));
            if !present {
                // Keep a leading billing block first, as Claude Code itself
                // does: moved off index 0 it becomes part of the cached prefix.
                let at = usize::from(
                    blocks
                        .first()
                        .and_then(|b| b.get("text"))
                        .and_then(Value::as_str)
                        .is_some_and(|t| t.starts_with(BILLING_PREFIX)),
                );
                blocks.insert(at, block);
            }
        }
        Some(_) => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::outbound::credential_store::SqlCipherCredentialStore;
    use crate::adapters::outbound::oauth::HttpOAuthClient;

    fn connector() -> HttpUpstreamConnector {
        HttpUpstreamConnector::new(
            Arc::new(SqlCipherCredentialStore),
            Arc::new(HttpOAuthClient::default()),
        )
    }

    fn request(body: Value, client_key: Option<&str>, session_id: &str) -> UpstreamRequest {
        UpstreamRequest {
            body,
            client_key: client_key.map(str::to_string),
            session_id: session_id.to_string(),
            hints: ClientHints::default(),
            ..UpstreamRequest::default()
        }
    }

    fn provider(format: ProviderFormat) -> Provider {
        Provider {
            name: "test".to_string(),
            base_url: "http://127.0.0.1:9".to_string(),
            format,
            models: Vec::new(),
            context_windows: std::collections::HashMap::new(),
            auto_model: None,
            headers: std::collections::HashMap::new(),
            session_header: None,
            code_assist: crate::domain::config::CodeAssistClient::default(),
            oauth: None,
            prompt_cache: crate::domain::config::PromptCachePolicy::Preserve,
        }
    }

    fn api_key(key: &str) -> AuthEntry {
        AuthEntry::Api {
            key: key.to_string(),
        }
    }

    #[test]
    fn default_paths_per_format() {
        assert_eq!(
            connector()
                .client(&provider(ProviderFormat::Anthropic), "default", false, None)
                .unwrap()
                .default_path(),
            "/v1/messages"
        );
        assert_eq!(
            connector()
                .client(&provider(ProviderFormat::Openai), "default", false, None)
                .unwrap()
                .default_path(),
            "/v1/chat/completions"
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn missing_key_is_an_error() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();
        let client = connector()
            .client(&provider(ProviderFormat::Anthropic), "default", false, None)
            .unwrap();
        let err = client.send(request(json!({}), None, "")).await.unwrap_err();
        assert!(matches!(err, UpstreamError::MissingApiKey { .. }));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn effective_key_passthrough_prefers_client_key() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();
        let p = provider(ProviderFormat::Anthropic);
        let client = connector()
            .client(&p, "default", true, Some(api_key("configured-key")))
            .unwrap();
        let key = client.effective_key(Some("client-key"));
        assert_eq!(key.as_deref(), Some("client-key"));
        // without a client key, falls back to the configured key
        let key = client.effective_key(None);
        assert_eq!(key.as_deref(), Some("configured-key"));
        // without passthrough, client key is ignored
        let client = connector()
            .client(&p, "default", false, Some(api_key("configured-key")))
            .unwrap();
        let key = client.effective_key(Some("client-key"));
        assert_eq!(key.as_deref(), Some("configured-key"));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn key_resolution_uses_auth_only() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        // auth key is used
        let p = provider(ProviderFormat::Anthropic);
        let client = connector()
            .client(&p, "default", false, Some(api_key("auth-key")))
            .unwrap();
        assert_eq!(client.configured_key().as_deref(), Some("auth-key"));

        // no key at all
        let p = provider(ProviderFormat::Anthropic);
        let client = connector().client(&p, "default", false, None).unwrap();
        assert_eq!(client.configured_key(), None);
    }

    /// Spin up a one-shot HTTP server that records the request headers it
    /// receives and returns them in the response body as JSON. Returns
    /// `(base_url, received_headers)`.
    async fn header_capture_server() -> (String, tokio::sync::oneshot::Receiver<HeaderMap>) {
        json_capture_server("{}").await
    }

    async fn json_capture_server(
        body: &'static str,
    ) -> (String, tokio::sync::oneshot::Receiver<HeaderMap>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            // parse the head: split headers from body on \r\n\r\n
            let head_end = buf
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .unwrap_or(buf.len());
            let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
            let mut headers = HeaderMap::new();
            for line in head.lines().skip(1) {
                if let Some((k, v)) = line.split_once(':') {
                    if let (Ok(k), Ok(v)) = (
                        reqwest::header::HeaderName::from_bytes(k.trim().as_bytes()),
                        HeaderValue::from_str(v.trim()),
                    ) {
                        headers.append(k, v);
                    }
                }
            }
            let _ = tx.send(headers);
            let body = body.as_bytes();
            let _ = sock
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await;
            let _ = sock.write_all(body).await;
        });
        (format!("http://{addr}"), rx)
    }

    fn usage_oauth_entry(account_id: Option<&str>) -> AuthEntry {
        AuthEntry::OAuth(OAuthTokens {
            access: "test-access".to_string(),
            refresh: "test-refresh".to_string(),
            expires: i64::MAX,
            account_id: account_id.map(str::to_string),
        })
    }

    #[tokio::test]
    async fn chatgpt_usage_uses_the_account_oauth_and_reads_quota_windows() {
        let (url, received) = json_capture_server(
            r#"{"rate_limit":{"primary_window":{"used_percent":20,"limit_window_seconds":18000,"reset_at":2000000000},"secondary_window":{"used_percent":35,"limit_window_seconds":604800,"reset_at":2000000100}}}"#,
        )
        .await;
        let mut provider = provider(ProviderFormat::OpenaiResponses);
        provider.name = "chatgpt".to_string();
        provider.oauth = Some(crate::domain::config::OAuthProvider {
            account_id_header: Some("chatgpt-account-id".to_string()),
            ..crate::domain::config::OAuthProvider::default()
        });
        let client = connector()
            .client(
                &provider,
                "personal",
                false,
                Some(usage_oauth_entry(Some("account-123"))),
            )
            .unwrap();

        let usage = client.fetch_usage_at(&url, UsageAuth::OAuth).await.unwrap();
        let headers = received.await.unwrap();

        assert_eq!(
            headers.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer test-access")
        );
        assert_eq!(
            headers
                .get("chatgpt-account-id")
                .and_then(|v| v.to_str().ok()),
            Some("account-123")
        );
        assert_eq!(usage.provider, "chatgpt");
        assert_eq!(usage.alias, "personal");
        assert!((usage.five_hour.as_ref().unwrap().utilization - 20.0).abs() < f64::EPSILON);
        assert!((usage.seven_day.as_ref().unwrap().utilization - 35.0).abs() < f64::EPSILON);
        assert_eq!(
            usage.five_hour.as_ref().unwrap().resets_at.as_deref(),
            Some("2000000000")
        );
    }

    #[tokio::test]
    async fn claude_usage_uses_oauth_headers_and_reads_extra_usage() {
        let (url, received) = json_capture_server(
            r#"{"five_hour":{"utilization":12.5,"resets_at":"2026-10-08T01:00:00Z"},"seven_day":{"utilization":45.0,"resets_at":"2026-10-12T00:00:00Z"},"extra_usage":{"is_enabled":true,"utilization":30.0}}"#,
        )
        .await;
        let mut provider = provider(ProviderFormat::Anthropic);
        provider.name = "claude".to_string();
        provider.oauth = Some(crate::domain::config::OAuthProvider {
            headers: std::collections::HashMap::from([(
                "anthropic-beta".to_string(),
                "oauth-2025-04-20".to_string(),
            )]),
            ..crate::domain::config::OAuthProvider::default()
        });
        let client = connector()
            .client(&provider, "max", false, Some(usage_oauth_entry(None)))
            .unwrap();

        let usage = client.fetch_usage_at(&url, UsageAuth::OAuth).await.unwrap();
        let headers = received.await.unwrap();

        assert_eq!(
            headers.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("oauth-2025-04-20")
        );
        assert!((usage.five_hour.as_ref().unwrap().utilization - 12.5).abs() < f64::EPSILON);
        assert!((usage.seven_day.as_ref().unwrap().utilization - 45.0).abs() < f64::EPSILON);
        assert!((usage.monthly.as_ref().unwrap().utilization - 30.0).abs() < f64::EPSILON);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn provider_headers_are_attached_to_request() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let (base, rx) = header_capture_server().await;
        let mut p = provider(ProviderFormat::Openai);
        p.base_url = base.clone();
        p.headers = std::collections::HashMap::from([
            (
                "HTTP-Referer".to_string(),
                "https://example.com".to_string(),
            ),
            ("X-Title".to_string(), "local-proxy".to_string()),
        ]);
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        client.send(request(json!({}), None, "")).await.unwrap();

        let received = rx.await.unwrap();
        assert_eq!(
            received.get("http-referer").and_then(|v| v.to_str().ok()),
            Some("https://example.com")
        );
        assert_eq!(
            received.get("x-title").and_then(|v| v.to_str().ok()),
            Some("local-proxy")
        );
        assert_eq!(
            received.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer key")
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn session_header_carries_client_session() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let (base, rx) = header_capture_server().await;
        let mut p = provider(ProviderFormat::Openai);
        p.base_url = base.clone();
        p.session_header = Some("x-opencode-session".to_string());
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        client
            .send(request(json!({}), None, "sess-1"))
            .await
            .unwrap();

        let received = rx.await.unwrap();
        assert_eq!(
            received
                .get("x-opencode-session")
                .and_then(|v| v.to_str().ok()),
            Some("sess-1")
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn provider_headers_override_auth_default() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let (base, rx) = header_capture_server().await;
        let mut p = provider(ProviderFormat::Openai);
        p.base_url = base.clone();
        p.headers = std::collections::HashMap::from([(
            "Authorization".to_string(),
            "Bearer custom".to_string(),
        )]);
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        client.send(request(json!({}), None, "")).await.unwrap();

        let received = rx.await.unwrap();
        assert_eq!(
            received.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer custom")
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn claude_client_user_agent_replaces_catalog_fallback() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let (base, rx) = header_capture_server().await;
        let mut p = provider(ProviderFormat::Anthropic);
        p.base_url = base;
        // A plain non-native provider is now cloaked; this test is about the
        // uncloaked path, which an `oauth.identity` provider exercises.
        p.oauth = Some(crate::domain::config::OAuthProvider {
            identity: Some("You are Claude Code, Anthropic's official CLI for Claude.".into()),
            ..crate::domain::config::OAuthProvider::default()
        });
        p.headers = std::collections::HashMap::from([(
            "user-agent".to_string(),
            "claude-cli/2.1.0 (external, cli)".to_string(),
        )]);
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        client
            .send(UpstreamRequest {
                hints: ClientHints {
                    user_agent: Some("claude-cli/9.9.9 (external, cli)".to_string()),
                    anthropic_beta: Some(
                        "extended-cache-ttl-2025-04-11,oauth-2025-04-20".to_string(),
                    ),
                },
                ..request(json!({}), None, "")
            })
            .await
            .unwrap();
        let received = rx.await.unwrap();
        assert_eq!(
            received.get("user-agent").and_then(|v| v.to_str().ok()),
            Some("claude-cli/9.9.9 (external, cli)")
        );
        assert_eq!(
            received.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("extended-cache-ttl-2025-04-11,oauth-2025-04-20")
        );

        // Anything that is not Claude Code keeps the catalog's value.
        let (base2, rx2) = header_capture_server().await;
        p.base_url = base2;
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        client
            .send(UpstreamRequest {
                hints: ClientHints {
                    user_agent: Some("curl/8.5.0".to_string()),
                    anthropic_beta: None,
                },
                ..request(json!({}), None, "")
            })
            .await
            .unwrap();
        let received = rx2.await.unwrap();
        assert_eq!(
            received.get("user-agent").and_then(|v| v.to_str().ok()),
            Some("claude-cli/2.1.0 (external, cli)")
        );
    }

    fn claude_code_hints() -> ClientHints {
        ClientHints {
            user_agent: Some("claude-cli/9.9.9 (external, cli)".to_string()),
            anthropic_beta: None,
        }
    }

    #[test]
    fn cloaked_providers_get_the_opencode_user_agent() {
        let mut headers = HeaderMap::new();
        apply_hints(
            &mut headers,
            &claude_code_hints(),
            ProviderFormat::Openai,
            true,
        )
        .unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("opencode/2.1.0")
        );
    }

    #[test]
    fn a_pinned_user_agent_survives_cloaking() {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static(
                "antigravity/hub/2.35.2 (aidev_client; os_type=darwin; arch=arm64; cl=1029311855)",
            ),
        );
        apply_hints(
            &mut headers,
            &claude_code_hints(),
            ProviderFormat::Gemini,
            true,
        )
        .unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some(
                "antigravity/hub/2.35.2 (aidev_client; os_type=darwin; arch=arm64; cl=1029311855)"
            )
        );
    }

    #[test]
    fn a_pinned_claude_cli_user_agent_does_not_survive_cloaking() {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static("claude-cli/2.1.0 (external, cli)"),
        );
        apply_hints(
            &mut headers,
            &claude_code_hints(),
            ProviderFormat::Anthropic,
            true,
        )
        .unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("opencode/2.1.0")
        );
    }

    #[test]
    fn an_uncloaked_provider_takes_the_client_user_agent() {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static("claude-cli/2.1.0 (external, cli)"),
        );
        apply_hints(
            &mut headers,
            &claude_code_hints(),
            ProviderFormat::Anthropic,
            false,
        )
        .unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("claude-cli/9.9.9 (external, cli)")
        );
    }

    #[test]
    fn other_clients_keep_their_own_user_agent_when_cloaking() {
        let hints = ClientHints {
            user_agent: Some("curl/8.5.0".to_string()),
            anthropic_beta: None,
        };
        let mut headers = HeaderMap::new();
        apply_hints(&mut headers, &hints, ProviderFormat::Openai, true).unwrap();
        assert!(headers.get(USER_AGENT).is_none());
    }

    #[test]
    fn cloaking_drops_the_beta_that_names_claude_code() {
        let hints = ClientHints {
            user_agent: None,
            anthropic_beta: Some(
                "claude-code-20250219,interleaved-thinking-2025-05-14".to_string(),
            ),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static("oauth-2025-04-20,claude-code-20250219"),
        );
        apply_hints(&mut headers, &hints, ProviderFormat::Anthropic, true).unwrap();
        assert_eq!(
            headers.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("oauth-2025-04-20,interleaved-thinking-2025-05-14")
        );
    }

    #[test]
    fn an_uncloaked_provider_keeps_the_client_beta_list() {
        let hints = ClientHints {
            user_agent: None,
            anthropic_beta: Some(
                "claude-code-20250219,interleaved-thinking-2025-05-14".to_string(),
            ),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static("oauth-2025-04-20,claude-code-20250219"),
        );
        apply_hints(&mut headers, &hints, ProviderFormat::Anthropic, false).unwrap();
        assert_eq!(
            headers.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("oauth-2025-04-20,claude-code-20250219,interleaved-thinking-2025-05-14")
        );
    }

    #[test]
    fn a_beta_list_with_nothing_left_is_removed() {
        let hints = ClientHints {
            user_agent: None,
            anthropic_beta: Some("claude-code-20250219".to_string()),
        };
        let mut headers = HeaderMap::new();
        apply_hints(&mut headers, &hints, ProviderFormat::Anthropic, true).unwrap();
        assert!(headers.get("anthropic-beta").is_none());
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn cloaked_provider_sends_the_opencode_user_agent_end_to_end() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let (base, rx) = header_capture_server().await;
        let mut p = provider(ProviderFormat::Anthropic);
        p.base_url = base;
        p.headers = std::collections::HashMap::from([(
            "user-agent".to_string(),
            "claude-cli/2.1.0 (external, cli)".to_string(),
        )]);
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        client
            .send(UpstreamRequest {
                hints: claude_code_hints(),
                ..request(json!({}), None, "")
            })
            .await
            .unwrap();
        let received = rx.await.unwrap();
        assert_eq!(
            received.get("user-agent").and_then(|v| v.to_str().ok()),
            Some("opencode/2.1.0")
        );
    }

    #[test]
    fn model_metadata_parses_context_without_inferring_from_names() {
        let models = discovered_models(&json!({"data": [
            {"id": "new-model", "context_length": 1_048_576},
            {"id": "routed", "context_length": 1_048_576, "top_provider": {"context_length": 128_000}},
            {"id": "anthropic", "max_input_tokens": 200_000},
            {"id": "local", "context_window": 65_536},
            {"id": "nested", "limit": {"context": 32_768}},
            {"id": "looks-like-1m", "context_length": 0},
            {"id": "invalid", "context_length": "1000000"},
            {"id": "missing"},
            {"context_length": 1_000_000}
        ]}));
        let windows: Vec<_> = models.iter().map(|model| model.context_window).collect();
        assert_eq!(
            windows,
            vec![
                Some(1_048_576),
                Some(128_000),
                Some(200_000),
                Some(65_536),
                Some(32_768),
                None,
                None,
                None
            ]
        );
    }

    #[test]
    fn catalog_context_matches_the_provider_and_exact_model_id() {
        let catalog = json!({
            "opencode-go": {"models": {"new-model": {"limit": {"context": 1_048_576}}}},
            "opencode": {"models": {"new-model": {"limit": {"context": 128_000}}}}
        });
        assert_eq!(
            catalog_context(&catalog, "opencode-go", "new-model"),
            Some(1_048_576)
        );
        assert_eq!(catalog_context(&catalog, "zen", "new-model"), Some(128_000));
        assert_eq!(
            catalog_context(&catalog, "other-provider", "new-model"),
            None
        );
        assert_eq!(
            catalog_context(&catalog, "opencode-go", "unknown-model"),
            None
        );
        assert_eq!(
            catalog_context(&Value::Null, "opencode-go", "new-model"),
            None
        );
    }

    #[test]
    fn antigravity_envelope_matches_cliproxyapi_shape() {
        let mut body = json!({"model": "gemini-4-argon-high", "request": {
            "contents": [{"role": "user", "parts": [{"text": "a"}]},
                         {"role": "model", "parts": [{"text": "b"}]},
                         {"role": "user", "parts": [{"text": "c"}]}],
            "systemInstruction": {"parts": [{"text": "s"}]},
            "tools": [{"functionDeclarations": [{"name": "t", "parametersJsonSchema": {"type": "object"}}]}],
            "generationConfig": {"maxOutputTokens": 9, "thinkingConfig": {"includeThoughts": true}},
            "safetySettings": [],
        }});
        antigravity_envelope(&mut body, "sess");
        let r = &body["request"];
        assert_eq!(body["requestType"], "agent");
        assert_eq!(body["userAgent"], "antigravity");
        assert_eq!(r["sessionId"], "sess");
        assert_eq!(r["systemInstruction"]["role"], "user");
        assert_eq!(
            r["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"]["type"],
            "object"
        );
        assert!(r.get("safetySettings").is_none());
        assert_eq!(r["generationConfig"], json!({}));
        assert_eq!(r["labels"]["last_step_index"], "1");
        let cascade = r["labels"]["cascade_id"].as_str().unwrap();
        let id = body["requestId"].as_str().unwrap();
        assert!(id.starts_with(&format!("agent/{cascade}/")) && id.ends_with("/2"));
        // Stable across turns of one session.
        let mut again = json!({"request": {"contents": []}});
        antigravity_envelope(&mut again, "sess");
        assert_eq!(again["request"]["labels"]["cascade_id"], cascade);
    }

    #[test]
    fn antigravity_envelope_keeps_claude_output_cap_and_validates_tools() {
        let mut body = json!({"model": "claude-opus-5-5-high", "request": {
            "contents": [{"role": "user", "parts": [{"text": "a"}]}],
            "tools": [{"functionDeclarations": [{"name": "t"}]}],
            "generationConfig": {"maxOutputTokens": 9},
        }});
        antigravity_envelope(&mut body, "s");
        let r = &body["request"];
        assert_eq!(r["generationConfig"]["maxOutputTokens"], 9);
        assert_eq!(
            r["toolConfig"]["functionCallingConfig"]["mode"],
            "VALIDATED"
        );
        assert_eq!(r["labels"]["used_claude"], "true");
    }

    #[test]
    fn antigravity_session_without_client_id_follows_first_user_turn() {
        let convo = |first: &str, last: &str| {
            let mut body = json!({"request": {"contents": [
                {"role": "user", "parts": [{"text": first}]},
                {"role": "model", "parts": [{"text": "x"}]},
                {"role": "user", "parts": [{"text": last}]}]}});
            antigravity_envelope(&mut body, "");
            body["request"]["sessionId"].as_str().unwrap().to_string()
        };
        assert_eq!(convo("a", "1"), convo("a", "2"));
        assert_ne!(convo("a", "1"), convo("b", "1"));
    }

    #[test]
    fn available_models_reads_model_keys() {
        let body = json!({"models": {"gemini-4-argon-high": {}, "gemini-3-flash": {}}});
        let ids: Vec<_> = available_models(&body).into_iter().map(|m| m.id).collect();
        assert_eq!(ids, ["gemini-3-flash", "gemini-4-argon-high"]);
    }

    #[test]
    fn opencode_usage_reads_the_three_meters() {
        let body = serde_json::json!({"usage": {
            "rolling": {"status": "ok", "percent": 30, "resetsAt": "2026-11-21T15:00:00.000Z"},
            "weekly": {"status": "rate-limited", "percent": 100, "resetsAt": "2026-11-23T00:00:00.000Z"},
            "monthly": {"status": "ok", "percent": 50, "resetsAt": "2026-12-01T00:00:00.000Z"}
        }});
        let (rolling, weekly, monthly) = parse_opencode_usage(&body).unwrap();
        assert!((rolling.unwrap().utilization - 30.0).abs() < f64::EPSILON);
        assert!((weekly.unwrap().utilization - 100.0).abs() < f64::EPSILON);
        assert_eq!(
            monthly.unwrap().resets_at.as_deref(),
            Some("2026-12-01T00:00:00.000Z")
        );
        assert!(parse_opencode_usage(&serde_json::json!({"usage": {}})).is_none());
        assert!(parse_opencode_usage(&serde_json::json!({})).is_none());
    }

    #[test]
    fn quota_models_dedupes_bucket_model_ids() {
        let body = json!({"buckets": [
            {"modelId": "gemini-3-flash", "tokenType": "REQUESTS"},
            {"modelId": "gemini-3.1-pro-preview", "tokenType": "REQUESTS"},
            {"modelId": "gemini-3-flash", "tokenType": "TOKENS"},
            {"tokenType": "REQUESTS"}
        ]});
        let ids: Vec<_> = quota_models(&body).into_iter().map(|m| m.id).collect();
        assert_eq!(ids, ["gemini-3-flash", "gemini-3.1-pro-preview"]);
    }

    #[test]
    fn discovered_models_reads_codex_slugs_and_skips_hidden() {
        let body = serde_json::json!({"models": [
            {"slug": "gpt-6.2-sol", "visibility": "list", "context_window": 400_000},
            {"slug": "internal", "visibility": "hide"},
        ]});
        assert_eq!(
            discovered_models(&body),
            vec![DiscoveredModel {
                id: "gpt-6.2-sol".to_string(),
                context_window: Some(400_000),
            }]
        );
    }

    #[tokio::test]
    async fn key_usage_reads_the_opencode_meters() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let head = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(head.starts_with("get /v1/usage"));
            assert!(head.contains("authorization: bearer key"));
            let body = br#"{"usage":{"rolling":{"status":"ok","percent":30,"resetsAt":"2026-11-21T15:00:00.000Z"},"weekly":{"status":"ok","percent":50,"resetsAt":"2026-11-23T00:00:00.000Z"},"monthly":{"status":"ok","percent":70,"resetsAt":"2026-12-01T00:00:00.000Z"}}}"#;
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            sock.write_all(head.as_bytes()).await.unwrap();
            sock.write_all(body).await.unwrap();
        });
        let mut p = provider(ProviderFormat::Openai);
        p.name = "opencode-go".to_string();
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        assert!(client.has_usage_endpoint());
        let usage = client
            .fetch_usage_at(&format!("http://{addr}/v1/usage"), UsageAuth::ApiKey)
            .await
            .unwrap();
        assert_eq!(usage.provider, "opencode-go");
        assert!((usage.five_hour.unwrap().utilization - 30.0).abs() < f64::EPSILON);
        assert!((usage.seven_day.unwrap().utilization - 50.0).abs() < f64::EPSILON);
        assert!((usage.monthly.unwrap().utilization - 70.0).abs() < f64::EPSILON);
    }

    #[tokio::test]
    async fn list_models_reads_upstream_ids() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            assert!(String::from_utf8_lossy(&buf[..n]).starts_with("GET /v1/models"));
            let body =
                br#"{"data":[{"id":"new-model-1","context_length":1048576},{"id":"new-model-2"}]}"#;
            let head = format!(
                "HTTP/1.1 200 OK
content-length: {}
connection: close

",
                body.len()
            );
            sock.write_all(head.as_bytes()).await.unwrap();
            sock.write_all(body).await.unwrap();
        });
        let mut p = provider(ProviderFormat::Openai);
        p.base_url = format!("http://{addr}");
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        assert_eq!(
            client.list_models().await,
            vec![
                DiscoveredModel {
                    id: "new-model-1".to_string(),
                    context_window: Some(1_048_576)
                },
                DiscoveredModel {
                    id: "new-model-2".to_string(),
                    context_window: None
                },
            ]
        );
    }

    /// One-shot server answering a request with `body` and `content_type`.
    async fn body_server(body: &'static str, content_type: &'static str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let head = format!(
                "HTTP/1.1 400 Bad Request\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = sock.write_all(body.as_bytes()).await;
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn error_responses_keep_status_content_type_and_body() {
        let base = body_server("upstream exploded", "text/plain").await;
        let mut p = provider(ProviderFormat::Openai);
        p.base_url = base;
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        let resp = client.send(request(json!({}), None, "")).await.unwrap();
        assert_eq!(resp.status, 400);
        assert_eq!(resp.content_type.as_deref(), Some("text/plain"));
        assert!(!resp.is_event_stream());
        let body = crate::domain::sse::collect(resp.body).await;
        assert_eq!(body, b"upstream exploded");
    }

    #[test]
    fn rate_limit_headers_from_codex_and_claude() {
        let mut headers = HeaderMap::new();
        assert_eq!(rate_limits_from(&headers), None);
        headers.insert(
            "anthropic-ratelimit-unified-5h-utilization",
            HeaderValue::from_static("0.25"),
        );
        headers.insert(
            "anthropic-ratelimit-unified-7d-utilization",
            HeaderValue::from_static("0.5"),
        );
        assert_eq!(rate_limits_from(&headers), Some((25.0, 50.0)));
        headers.insert(
            "x-codex-primary-used-percent",
            HeaderValue::from_static("10"),
        );
        headers.insert(
            "x-codex-secondary-used-percent",
            HeaderValue::from_static("20"),
        );
        assert_eq!(rate_limits_from(&headers), Some((10.0, 20.0)));
    }

    fn oauth_provider(token_url: String) -> Provider {
        let mut p = provider(ProviderFormat::Anthropic);
        p.oauth = Some(OAuthProvider {
            authorize_url: "https://claude.ai/oauth/authorize".to_string(),
            token_url,
            client_id: "client-1".to_string(),
            scopes: vec!["user:inference".to_string()],
            redirect_uri: "https://console.anthropic.com/oauth/code/callback".to_string(),
            headers: std::collections::HashMap::from([(
                "anthropic-beta".to_string(),
                "oauth-2025-04-20".to_string(),
            )]),
            identity: Some("You are Claude Code, Anthropic's official CLI for Claude.".to_string()),
            ..OAuthProvider::default()
        });
        p
    }

    fn oauth_entry(access: &str, refresh: &str, expires: i64) -> AuthEntry {
        AuthEntry::OAuth(OAuthTokens {
            access: access.to_string(),
            refresh: refresh.to_string(),
            expires,
            account_id: None,
        })
    }

    #[test]
    fn identity_injection_shapes() {
        let id = "You are Claude Code, Anthropic's official CLI for Claude.";
        let mut body = json!({"model": "m"});
        inject_identity(&mut body, id);
        assert_eq!(body["system"][0]["text"], id);

        let mut body = json!({"system": "client prompt"});
        inject_identity(&mut body, id);
        assert_eq!(body["system"][0]["text"], id);
        assert_eq!(body["system"][1]["text"], "client prompt");

        let mut body = json!({"system": [{"type": "text", "text": "other"}]});
        inject_identity(&mut body, id);
        assert_eq!(body["system"][0]["text"], id);
        assert_eq!(body["system"][1]["text"], "other");

        // Thread continuation: the client's system is sent verbatim.
        let continued = json!({"thread": {"type": "continue", "previous_message_id": "m"}, "system": [{"type": "text", "text": "x-anthropic-billing-header: cch=1"}]});
        let mut body = continued.clone();
        inject_identity(&mut body, id);
        assert_eq!(body, continued);

        // already first: not duplicated
        let mut body = json!({"system": [{"type": "text", "text": id}]});
        inject_identity(&mut body, id);
        assert_eq!(body["system"].as_array().unwrap().len(), 1);

        let mut body = json!({"system": [{"type": "text", "text": "x-anthropic-billing-header: cch=1"}, {"type": "text", "text": id}]});
        let before = body.clone();
        inject_identity(&mut body, id);
        assert_eq!(body, before);

        // `claude -p` sends the SDK identity instead: ours goes after billing.
        let mut body = json!({"system": [{"type": "text", "text": "x-anthropic-billing-header: cch=1"}, {"type": "text", "text": "sdk"}]});
        inject_identity(&mut body, id);
        assert_eq!(
            body["system"][0]["text"],
            "x-anthropic-billing-header: cch=1"
        );
        assert_eq!(body["system"][1]["text"], id);
        assert_eq!(body["system"][2]["text"], "sdk");
    }

    /// One-shot server that records the full request head and body.
    async fn full_capture_server() -> (String, tokio::sync::oneshot::Receiver<(String, String)>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = sock.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(head_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_lowercase();
                    let len = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if buf.len() >= head_end + 4 + len {
                        break;
                    }
                }
            }
            let head_end = buf
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .map_or(buf.len(), |p| p + 4);
            let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
            let body = String::from_utf8_lossy(&buf[head_end..]).to_string();
            let _ = tx.send((head, body));
            let payload = b"{}";
            let _ = sock
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        payload.len()
                    )
                    .as_bytes(),
                )
                .await;
            let _ = sock.write_all(payload).await;
        });
        (format!("http://{addr}"), rx)
    }

    /// One-shot token endpoint answering with `response_body`.
    async fn token_server(
        response_body: &'static str,
    ) -> (String, tokio::sync::oneshot::Receiver<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let n = sock.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(head_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_lowercase();
                    let len = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if buf.len() >= head_end + 4 + len {
                        break;
                    }
                }
            }
            let head_end = buf
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .map_or(buf.len(), |p| p + 4);
            let _ = tx.send(String::from_utf8_lossy(&buf[head_end..]).to_string());
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                response_body.len()
            );
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = sock.write_all(response_body.as_bytes()).await;
        });
        (format!("http://{addr}"), rx)
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn oauth_request_uses_bearer_beta_and_identity() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let (base, rx) = full_capture_server().await;
        let mut p = oauth_provider(String::new());
        p.base_url = base;
        let tokens = now_ms() + 3_600_000;
        let client = connector()
            .client(
                &p,
                "default",
                true,
                Some(oauth_entry("sk-ant-oat01-live", "ref", tokens)),
            )
            .unwrap();
        let body = json!({
            "model": "m",
            "max_tokens": 1,
            "system": "client prompt",
            "messages": []
        });
        client
            .send(request(body, Some("client-key"), ""))
            .await
            .unwrap();

        let (head, body) = rx.await.unwrap();
        let head = head.to_lowercase();
        assert!(
            head.contains("authorization: bearer sk-ant-oat01-live"),
            "bearer auth missing: {head}"
        );
        assert!(head.contains("anthropic-beta: oauth-2025-04-20"));
        assert!(head.contains("anthropic-version: 2023-06-01"));
        assert!(!head.contains("x-api-key"));
        assert!(!head.contains("client-key"));

        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            body["system"][0]["text"],
            "You are Claude Code, Anthropic's official CLI for Claude."
        );
        assert_eq!(body["system"][1]["text"], "client prompt");
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn expired_oauth_refreshes_and_persists() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "local-proxy-oauth-upstream-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("LOCAL_PROXY_CONFIG_DIR", &dir);

        let (token_base, tokens_rx) = token_server(
            r#"{"access_token":"fresh-acc","refresh_token":"fresh-ref","expires_in":3600}"#,
        )
        .await;
        let (base, rx) = header_capture_server().await;
        let mut p = oauth_provider(token_base);
        p.base_url = base;
        SqlCipherCredentialStore
            .insert(
                &p.name,
                "default",
                &AuthEntry::OAuth(OAuthTokens {
                    access: "stale-acc".to_string(),
                    refresh: "old-ref".to_string(),
                    expires: 0,
                    account_id: None,
                }),
            )
            .unwrap();
        let client = connector()
            .client(
                &p,
                "default",
                false,
                Some(oauth_entry("stale-acc", "old-ref", 0)),
            )
            .unwrap();
        client.send(request(json!({}), None, "")).await.unwrap();

        let received = rx.await.unwrap();
        assert_eq!(
            received.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer fresh-acc")
        );
        let refresh_body: Value = serde_json::from_str(&tokens_rx.await.unwrap()).unwrap();
        assert_eq!(refresh_body["grant_type"], "refresh_token");
        assert_eq!(refresh_body["refresh_token"], "old-ref");

        let persisted = SqlCipherCredentialStore
            .get(&p.name, "default")
            .unwrap()
            .unwrap();
        let refreshed = persisted.oauth().unwrap();
        assert_eq!(refreshed.access, "fresh-acc");
        assert_eq!(refreshed.refresh, "fresh-ref");

        std::env::remove_var("LOCAL_PROXY_CONFIG_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
