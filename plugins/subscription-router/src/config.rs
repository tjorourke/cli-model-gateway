//! Plugin configuration: the camelCase JSON shape and its validated form.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use agentgateway_sdk::{Error, Result};
use http::{HeaderName, HeaderValue, Uri};
use serde::{Deserialize, Serialize};

/// Subscription tier a request is routed to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Tier {
    SuperHigh,
    High,
    Medium,
    Low,
}

impl Tier {
    pub const ALL: [Tier; 4] = [Tier::SuperHigh, Tier::High, Tier::Medium, Tier::Low];

    pub const fn as_str(self) -> &'static str {
        match self {
            Tier::SuperHigh => "super-high",
            Tier::High => "high",
            Tier::Medium => "medium",
            Tier::Low => "low",
        }
    }
}

const DEFAULT_TASK_KINDS: &[(&str, Tier)] = &[
    ("plan", Tier::SuperHigh),
    ("architecture", Tier::SuperHigh),
    ("debug", Tier::SuperHigh),
    ("review", Tier::SuperHigh),
    ("design", Tier::SuperHigh),
    ("code", Tier::High),
    ("implement", Tier::High),
    ("build", Tier::High),
    ("refactor", Tier::High),
    ("edit", Tier::Medium),
    ("summarise", Tier::Medium),
    ("summarize", Tier::Medium),
    ("draft", Tier::Medium),
    ("explain", Tier::Medium),
    ("write", Tier::Medium),
    ("quick", Tier::Low),
    ("triage", Tier::Low),
    ("classify", Tier::Low),
    ("lookup", Tier::Low),
    ("status", Tier::Low),
    ("chat", Tier::Low),
];

const DEFAULT_AUTH_KEYWORDS: &[&str] = &[
    "session expired",
    "re-login",
    "not logged in",
    "unauthorized",
    "invalid_grant",
    "token expired",
    "token has expired",
    "expired token",
    "token_expired",
    "session has expired",
    "cli_not_signed_in",
    "authentication required",
    "login required",
    "re-authenticate",
    "credentials",
    // Wording used by cli-openai-bridge for a CLI that needs a new login.
    "not signed in",
    "needs a new login",
    "relogin_required",
];

/// Raw JSON configuration. Every field has a default, so `{}` is valid.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// Path suffixes that are inspected for `"model": "auto"` (POST only).
    pub route_paths: Vec<String>,
    /// Largest request body that is buffered for inspection.
    pub max_body_bytes: usize,
    /// Tier -> upstream model name. Unset tiers map to their own name.
    pub tier_models: HashMap<Tier, String>,
    /// Tier -> upstream model name for requests carrying `tools` (without Anthropic auth).
    pub tool_tier_models: HashMap<Tier, String>,
    /// Tier -> upstream model name for requests carrying `tools` and Anthropic client auth.
    pub oauth_tool_tier_models: HashMap<Tier, String>,
    /// Extra model aliases (lowercase model name -> tier), checked before built-in Claude aliases.
    pub model_aliases: HashMap<String, Tier>,
    /// Extra `X-Task-Kind` values, merged over the built-in table.
    pub task_kind_tiers: HashMap<String, Tier>,
    /// `X-Caller` value -> tier.
    pub caller_tiers: HashMap<String, Tier>,
    /// Prompts shorter than this (and with no code fences or tools) go to `low`.
    pub short_prompt_chars: usize,
    /// Prompts longer than this go to `high`.
    pub long_prompt_chars: usize,
    /// Number of fenced code blocks that sends a prompt to `high`.
    pub code_fence_threshold: usize,
    /// Profile status endpoint polled for usage, e.g.
    /// `http://host.docker.internal:18780/claude/profiles/status`.
    pub quota_status_url: Option<String>,
    /// How long a status poll is reused.
    pub quota_ttl_seconds: u64,
    /// Local JSON file with manual caps, reloaded when it changes.
    pub quota_file: Option<String>,
    /// Usage percentage at or above which a profile counts as exhausted.
    pub max_usage_pct: f64,
    /// Model or tier name -> profiles that can serve it.
    pub model_profiles: HashMap<String, Vec<String>>,
    /// `Retry-After` sent with gated responses.
    pub retry_after_seconds: u32,
    /// How much of a 502/503 body is searched for auth-expiry keywords.
    pub max_inspect_bytes: usize,
    /// Replaces the built-in auth-expiry keyword list.
    pub auth_keywords: Option<Vec<String>>,
    /// Webhook that receives auth-expiry alerts.
    pub alert_webhook_url: Option<String>,
    /// Environment variable read for the webhook when `alertWebhookUrl` is unset.
    pub alert_webhook_url_env: String,
    /// Name of the environment variable containing the optional Bearer token.
    pub alert_webhook_token_env: String,
    /// File the alert dedup state is persisted to.
    pub alert_state_file: Option<String>,
    /// Re-alert a still-failing backend after this long. 0 alerts once until recovery.
    pub alert_cooldown_seconds: u64,
    /// Upper bound on each host HTTP callout (status poll, webhook).
    pub callout_timeout_ms: u64,
    /// CEL property path read in the response phase to name the backend in
    /// alerts, e.g. `["llm", "provider"]`. An unset property reads as `unknown`.
    pub backend_property: Vec<String>,
    /// Token file written by the host token sync. Setting it enables native
    /// OAuth injection for gateway-owned Claude accounts.
    pub oauth_tokens_file: Option<String>,
    /// Profile name -> internal header that carries its `Bearer` token to the
    /// model's request transformation, e.g. `primary -> x-agw-claude-primary-auth`.
    pub oauth_profiles: HashMap<String, String>,
    /// Pinned model -> the one profile that serves it, with no fallback.
    pub oauth_pin_models: HashMap<String, String>,
    /// Profiles in the order the `oauthToolTierModels` chains try them.
    pub oauth_tier_order: Vec<String>,
    /// Tier -> model whose chain starts at the second profile of `oauthTierOrder`.
    pub oauth_secondary_tier_models: HashMap<Tier, String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            route_paths: vec![
                "/v1/chat/completions".into(),
                "/v1/responses".into(),
                "/v1/messages".into(),
            ],
            max_body_bytes: 16 * 1024 * 1024,
            tier_models: HashMap::new(),
            tool_tier_models: HashMap::new(),
            oauth_tool_tier_models: HashMap::new(),
            model_aliases: HashMap::new(),
            task_kind_tiers: HashMap::new(),
            caller_tiers: HashMap::new(),
            short_prompt_chars: 300,
            long_prompt_chars: 12_000,
            code_fence_threshold: 2,
            quota_status_url: None,
            quota_ttl_seconds: 30,
            quota_file: None,
            max_usage_pct: 95.0,
            model_profiles: HashMap::new(),
            retry_after_seconds: 60,
            max_inspect_bytes: 8192,
            auth_keywords: None,
            alert_webhook_url: None,
            alert_webhook_url_env: "SUBSCRIPTION_ROUTER_ALERT_WEBHOOK".into(),
            alert_webhook_token_env: "SUBSCRIPTION_ROUTER_ALERT_WEBHOOK_TOKEN".into(),
            alert_state_file: None,
            alert_cooldown_seconds: 3600,
            callout_timeout_ms: 3000,
            backend_property: vec!["llm".into(), "provider".into()],
            oauth_tokens_file: None,
            oauth_profiles: HashMap::new(),
            oauth_pin_models: HashMap::new(),
            oauth_tier_order: vec!["primary".into(), "secondary".into()],
            oauth_secondary_tier_models: HashMap::new(),
        }
    }
}

/// Internal auth headers must match this shape, so the client-spoofing strip covers them.
pub const OAUTH_HEADER_PREFIX: &str = "x-agw-claude-";
pub const OAUTH_HEADER_SUFFIX: &str = "-auth";

/// True for a header name the plugin reserves for gateway-owned Claude tokens.
pub fn is_oauth_header(name: &str) -> bool {
    name.len() > OAUTH_HEADER_PREFIX.len() + OAUTH_HEADER_SUFFIX.len()
        && name.starts_with(OAUTH_HEADER_PREFIX)
        && name.ends_with(OAUTH_HEADER_SUFFIX)
}

/// Validated native OAuth injection settings.
#[derive(Debug, Clone)]
pub struct OAuthSettings {
    pub tokens_file: PathBuf,
    /// Profile name -> internal header name.
    pub profile_headers: HashMap<String, HeaderName>,
    /// Pinned model -> profile name.
    pub pin_models: HashMap<String, String>,
    pub tier_order: Vec<String>,
    pub secondary_tier_models: HashMap<Tier, String>,
}

/// Upstream model name for each tier.
#[derive(Debug, Clone)]
pub struct TierModels {
    super_high: String,
    high: String,
    medium: String,
    low: String,
}

impl TierModels {
    pub fn get(&self, tier: Tier) -> &str {
        match tier {
            Tier::SuperHigh => &self.super_high,
            Tier::High => &self.high,
            Tier::Medium => &self.medium,
            Tier::Low => &self.low,
        }
    }

    /// The tier a model name belongs to, if it is one of the tier models.
    pub fn tier_for_model(&self, model: &str) -> Option<Tier> {
        Tier::ALL.into_iter().find(|tier| self.get(*tier) == model)
    }
}

/// Validated configuration used on the request and response paths.
#[derive(Debug, Clone)]
pub struct Settings {
    pub route_paths: Vec<String>,
    pub max_body_bytes: usize,
    pub tier_models: TierModels,
    pub tool_tier_models: HashMap<Tier, String>,
    pub oauth_tool_tier_models: HashMap<Tier, String>,
    /// Keys are lowercase.
    pub model_aliases: HashMap<String, Tier>,
    /// Keys are lowercase.
    pub task_kind_tiers: HashMap<String, Tier>,
    /// Keys are lowercase.
    pub caller_tiers: HashMap<String, Tier>,
    pub short_prompt_chars: usize,
    pub long_prompt_chars: usize,
    pub code_fence_threshold: usize,
    pub quota_status_url: Option<Uri>,
    pub quota_ttl: Duration,
    pub quota_file: Option<PathBuf>,
    pub max_usage_pct: f64,
    pub model_profiles: HashMap<String, Vec<String>>,
    pub retry_after: HeaderValue,
    pub max_inspect_bytes: usize,
    /// Lowercase.
    pub auth_keywords: Vec<String>,
    pub alert_webhook: Option<Uri>,
    pub alert_webhook_authorization: Option<HeaderValue>,
    pub alert_state_file: Option<PathBuf>,
    pub alert_cooldown_seconds: u64,
    pub callout_timeout: Duration,
    pub backend_property: Vec<String>,
    /// `None` when `oauthTokensFile` is unset.
    pub oauth: Option<OAuthSettings>,
}

fn invalid(message: impl std::fmt::Display) -> Error {
    Error::msg(format!("invalid subscription-router config: {message}"))
}

fn parse_url(field: &str, raw: &str) -> Result<Uri> {
    let uri: Uri = raw
        .trim()
        .parse()
        .map_err(|error| invalid(format!("{field} is not a valid URL: {error}")))?;
    let http = matches!(uri.scheme_str(), Some("http" | "https"));
    if !http || uri.authority().is_none() {
        return Err(invalid(format!("{field} must be an absolute http(s) URL")));
    }
    Ok(uri)
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

fn lowercase_keys(field: &str, map: HashMap<String, Tier>) -> Result<HashMap<String, Tier>> {
    let mut out = HashMap::with_capacity(map.len());
    for (key, tier) in map {
        let key = key.trim().to_ascii_lowercase();
        if key.is_empty() {
            return Err(invalid(format!("{field} has an empty key")));
        }
        out.insert(key, tier);
    }
    Ok(out)
}

/// The raw `oauth*` fields, split out of [`Config`] for validation.
struct OAuthConfig {
    tokens_file: Option<String>,
    profiles: HashMap<String, String>,
    pin_models: HashMap<String, String>,
    tier_order: Vec<String>,
    secondary: HashMap<Tier, String>,
}

/// Validates the `oauth*` fields. `None` when injection is not configured.
fn oauth_settings(
    config: OAuthConfig,
    validate_tier_map: impl Fn(&str, HashMap<Tier, String>) -> Result<HashMap<Tier, String>>,
) -> Result<Option<OAuthSettings>> {
    let OAuthConfig {
        tokens_file,
        profiles,
        pin_models,
        tier_order: raw_tier_order,
        secondary,
    } = config;
    let Some(tokens_file) = non_empty(tokens_file) else {
        if !profiles.is_empty() || !pin_models.is_empty() || !secondary.is_empty() {
            return Err(invalid(
                "oauthProfiles, oauthPinModels and oauthSecondaryTierModels need oauthTokensFile",
            ));
        }
        return Ok(None);
    };
    if profiles.is_empty() {
        return Err(invalid(
            "oauthTokensFile needs at least one oauthProfiles entry",
        ));
    }
    let mut profile_headers = HashMap::with_capacity(profiles.len());
    for (profile, header) in profiles {
        let profile = profile.trim().to_owned();
        if profile.is_empty() {
            return Err(invalid("oauthProfiles has an empty profile name"));
        }
        let header = header.trim().to_ascii_lowercase();
        let name = HeaderName::from_bytes(header.as_bytes())
            .ok()
            .filter(|name| is_oauth_header(name.as_str()))
            .ok_or_else(|| {
                invalid(format!(
                    "oauthProfiles.{profile} must be a header named {OAUTH_HEADER_PREFIX}<name>{OAUTH_HEADER_SUFFIX}"
                ))
            })?;
        profile_headers.insert(profile, name);
    }
    let known = |field: &str, profile: &str| -> Result<String> {
        let profile = profile.trim();
        if profile_headers.contains_key(profile) {
            Ok(profile.to_owned())
        } else {
            Err(invalid(format!(
                "{field} names profile '{profile}', which is not in oauthProfiles"
            )))
        }
    };
    let mut tier_order: Vec<String> = Vec::with_capacity(raw_tier_order.len());
    for profile in &raw_tier_order {
        let profile = known("oauthTierOrder", profile)?;
        if tier_order.contains(&profile) {
            return Err(invalid(format!("oauthTierOrder lists '{profile}' twice")));
        }
        tier_order.push(profile);
    }
    if tier_order.is_empty() {
        return Err(invalid("oauthTierOrder must not be empty"));
    }
    let mut pins = HashMap::with_capacity(pin_models.len());
    for (model, profile) in pin_models {
        let model = model.trim().to_owned();
        if model.is_empty() {
            return Err(invalid("oauthPinModels has an empty key"));
        }
        let profile = known(&format!("oauthPinModels.{model}"), &profile)?;
        pins.insert(model, profile);
    }
    Ok(Some(OAuthSettings {
        tokens_file: PathBuf::from(tokens_file),
        profile_headers,
        pin_models: pins,
        tier_order,
        secondary_tier_models: validate_tier_map("oauthSecondaryTierModels", secondary)?,
    }))
}

impl Settings {
    /// Validates `config`. `env` resolves the webhook environment variables.
    pub fn from_config(config: Config, env: impl Fn(&str) -> Option<String>) -> Result<Self> {
        if config.max_body_bytes == 0 {
            return Err(invalid("maxBodyBytes must be greater than 0"));
        }
        if config.max_inspect_bytes == 0 {
            return Err(invalid("maxInspectBytes must be greater than 0"));
        }
        if config.quota_ttl_seconds == 0 {
            return Err(invalid("quotaTtlSeconds must be greater than 0"));
        }
        if config.callout_timeout_ms == 0 {
            return Err(invalid("calloutTimeoutMs must be greater than 0"));
        }
        if !(config.max_usage_pct > 0.0 && config.max_usage_pct <= 100.0) {
            return Err(invalid("maxUsagePct must be in (0, 100]"));
        }
        if config.short_prompt_chars >= config.long_prompt_chars {
            return Err(invalid(
                "shortPromptChars must be less than longPromptChars",
            ));
        }
        if config.code_fence_threshold == 0 {
            return Err(invalid("codeFenceThreshold must be greater than 0"));
        }
        if config
            .backend_property
            .iter()
            .any(|segment| segment.trim().is_empty())
        {
            return Err(invalid("backendProperty must not have empty segments"));
        }
        if config.route_paths.is_empty() {
            return Err(invalid("routePaths must not be empty"));
        }
        let mut route_paths = Vec::with_capacity(config.route_paths.len());
        for path in config.route_paths {
            let path = path.trim_end_matches('/').to_owned();
            if !path.starts_with('/') {
                return Err(invalid("routePaths entries must start with '/'"));
            }
            route_paths.push(path);
        }

        let mut models = config.tier_models;
        let mut tier_model = |tier: Tier| -> Result<String> {
            let model = models
                .remove(&tier)
                .unwrap_or_else(|| tier.as_str().to_owned());
            if model.trim().is_empty() {
                return Err(invalid(format!(
                    "tierModels.{} must not be empty",
                    tier.as_str()
                )));
            }
            Ok(model)
        };
        let tier_models = TierModels {
            super_high: tier_model(Tier::SuperHigh)?,
            high: tier_model(Tier::High)?,
            medium: tier_model(Tier::Medium)?,
            low: tier_model(Tier::Low)?,
        };

        let validate_tier_map =
            |field: &str, map: HashMap<Tier, String>| -> Result<HashMap<Tier, String>> {
                let mut out = HashMap::with_capacity(map.len());
                for (tier, model) in map {
                    let model = model.trim().to_owned();
                    if model.is_empty() {
                        return Err(invalid(format!("{field}.{} must not be empty", tier.as_str())));
                    }
                    out.insert(tier, model);
                }
                Ok(out)
            };
        let tool_tier_models = validate_tier_map("toolTierModels", config.tool_tier_models)?;
        let oauth_tool_tier_models =
            validate_tier_map("oauthToolTierModels", config.oauth_tool_tier_models)?;
        let oauth = oauth_settings(
            OAuthConfig {
                tokens_file: config.oauth_tokens_file,
                profiles: config.oauth_profiles,
                pin_models: config.oauth_pin_models,
                tier_order: config.oauth_tier_order,
                secondary: config.oauth_secondary_tier_models,
            },
            validate_tier_map,
        )?;
        let model_aliases = lowercase_keys("modelAliases", config.model_aliases)?;

        let mut task_kind_tiers: HashMap<String, Tier> = DEFAULT_TASK_KINDS
            .iter()
            .map(|(kind, tier)| ((*kind).to_owned(), *tier))
            .collect();
        task_kind_tiers.extend(lowercase_keys("taskKindTiers", config.task_kind_tiers)?);
        let caller_tiers = lowercase_keys("callerTiers", config.caller_tiers)?;

        for (model, profiles) in &config.model_profiles {
            if model.trim().is_empty() {
                return Err(invalid("modelProfiles has an empty key"));
            }
            if profiles.iter().any(|profile| profile.trim().is_empty()) {
                return Err(invalid(format!(
                    "modelProfiles.{model} has an empty profile name"
                )));
            }
        }

        let auth_keywords: Vec<String> = match config.auth_keywords {
            Some(keywords) => keywords
                .into_iter()
                .map(|keyword| keyword.trim().to_lowercase())
                .filter(|keyword| !keyword.is_empty())
                .collect(),
            None => DEFAULT_AUTH_KEYWORDS
                .iter()
                .map(|keyword| (*keyword).to_owned())
                .collect(),
        };

        let quota_status_url = non_empty(config.quota_status_url)
            .map(|url| parse_url("quotaStatusUrl", &url))
            .transpose()?;

        let webhook_env = |name: &str| {
            let name = name.trim();
            if name.is_empty() {
                None
            } else {
                non_empty(env(name))
            }
        };
        let alert_webhook = match non_empty(config.alert_webhook_url) {
            Some(url) => Some(parse_url("alertWebhookUrl", &url)?),
            None => {
                let name = config.alert_webhook_url_env.trim();
                webhook_env(name)
                    .map(|url| parse_url(&format!("environment variable {name}"), &url))
                    .transpose()?
            }
        };

        let alert_webhook_authorization = webhook_env(&config.alert_webhook_token_env)
            .map(|token| {
                let mut header = HeaderValue::from_str(&format!("Bearer {}", token.trim()))
                    .map_err(|_| invalid("invalid alert webhook Bearer token"))?;
                header.set_sensitive(true);
                Ok::<_, Error>(header)
            })
            .transpose()?;

        Ok(Self {
            route_paths,
            max_body_bytes: config.max_body_bytes,
            tier_models,
            tool_tier_models,
            oauth_tool_tier_models,
            model_aliases,
            task_kind_tiers,
            caller_tiers,
            short_prompt_chars: config.short_prompt_chars,
            long_prompt_chars: config.long_prompt_chars,
            code_fence_threshold: config.code_fence_threshold,
            quota_status_url,
            quota_ttl: Duration::from_secs(config.quota_ttl_seconds),
            quota_file: non_empty(config.quota_file).map(PathBuf::from),
            max_usage_pct: config.max_usage_pct,
            model_profiles: config.model_profiles,
            retry_after: HeaderValue::from(config.retry_after_seconds),
            max_inspect_bytes: config.max_inspect_bytes,
            auth_keywords,
            alert_webhook,
            alert_webhook_authorization,
            alert_state_file: non_empty(config.alert_state_file).map(PathBuf::from),
            alert_cooldown_seconds: config.alert_cooldown_seconds,
            callout_timeout: Duration::from_millis(config.callout_timeout_ms),
            backend_property: config.backend_property,
            oauth,
        })
    }

    /// Maps Claude model names (and any configured `modelAliases`) to a tier.
    /// Strips an optional context-window suffix such as `[1m]`.
    pub fn resolve_model_alias(&self, model: &str) -> Option<Tier> {
        let lower = model.trim().to_ascii_lowercase();
        if let Some(&tier) = self.model_aliases.get(&lower) {
            return Some(tier);
        }
        let normalized = match lower.split_once('[') {
            Some((base, _)) if lower.ends_with(']') => base.trim(),
            _ => lower.as_str(),
        };
        if let Some(&tier) = self.model_aliases.get(normalized) {
            return Some(tier);
        }
        if normalized == "haiku" || normalized.starts_with("claude-haiku-") {
            Some(Tier::Low)
        } else if normalized == "sonnet" || normalized.starts_with("claude-sonnet-") {
            Some(Tier::Medium)
        } else if normalized == "opus" || normalized.starts_with("claude-opus-") {
            Some(Tier::High)
        } else if normalized == "fable" || normalized.starts_with("claude-fable-") {
            Some(Tier::SuperHigh)
        } else {
            None
        }
    }

    /// True when tool-bearing requests have dedicated tool or OAuth-tool tier targets.
    pub fn has_tool_tier_routing(&self) -> bool {
        !self.tool_tier_models.is_empty() || !self.oauth_tool_tier_models.is_empty()
    }

    /// Picks the upstream model for `tier`, preferring OAuth-tool or tool tiers
    /// when `has_tools` is true and those maps are configured.
    /// Returns `(target_model, used_tool_tier)`.
    pub fn target_for_tier(
        &self,
        tier: Tier,
        has_tools: bool,
        has_anthropic_auth: bool,
    ) -> (&str, bool) {
        if has_tools {
            if has_anthropic_auth
                && let Some(model) = self.oauth_tool_tier_models.get(&tier)
            {
                return (model.as_str(), true);
            }
            if let Some(model) = self.tool_tier_models.get(&tier) {
                return (model.as_str(), true);
            }
        }
        (self.tier_models.get(tier), false)
    }
}
