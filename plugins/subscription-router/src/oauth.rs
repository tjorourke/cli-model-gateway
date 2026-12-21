//! Native OAuth injection for gateway-owned Claude accounts.
//!
//! The host token sync keeps a JSON file of each profile's current Claude Code
//! access token. For a pinned or OAuth-tier model, the plugin puts each eligible
//! profile's `Bearer` token in that profile's internal header; the model's
//! request transformation copies it into `authorization` and removes the
//! internal headers, so only the chosen account's token reaches Anthropic.
//!
//! Token values are never logged or formatted with `Debug`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use agentgateway_sdk::{LogLevel, log};
use http::{HeaderName, HeaderValue};
use serde_json::Value;

use crate::config::{OAuthSettings, Settings, Tier};
use crate::quota::Profiles;

/// Only Claude Code OAuth access tokens are injected, never API keys.
const OAUTH_TOKEN_PREFIX: &str = "sk-ant-oat";
/// A token this close to expiry is treated as expired.
const EXPIRY_SKEW_MS: f64 = 30_000.0;
/// Beta flag Anthropic requires on requests authorised with an OAuth token.
pub(crate) const OAUTH_BETA: &str = "oauth-2025-04-20";
pub(crate) const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";

/// One profile's entry in the token file.
#[derive(Clone, Default)]
pub(crate) struct TokenEntry {
    access_token: Option<String>,
    /// Epoch milliseconds.
    expires_at: Option<f64>,
    /// The profile has a usage cap, so it needs an open status row to be used.
    gated: bool,
}

impl std::fmt::Debug for TokenEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenEntry")
            .field(
                "access_token",
                &self.access_token.as_ref().map(|_| "<redacted>"),
            )
            .field("expires_at", &self.expires_at)
            .field("gated", &self.gated)
            .finish()
    }
}

pub(crate) type Tokens = HashMap<String, TokenEntry>;

/// Parses `{"profiles": {"<name>": {"accessToken", "expiresAt", "gated"}}}`.
/// Fields of the wrong type read as absent, so one bad entry cannot break the rest.
/// Errors carry only the JSON position, never file content.
pub(crate) fn parse_tokens(bytes: &[u8]) -> std::result::Result<Tokens, String> {
    let root: Value = serde_json::from_slice(bytes).map_err(|error| {
        format!(
            "{:?} error at line {} column {}",
            error.classify(),
            error.line(),
            error.column()
        )
    })?;
    let Some(profiles) = root.get("profiles").and_then(Value::as_object) else {
        return Err("no profiles object".to_owned());
    };
    Ok(profiles
        .iter()
        .map(|(name, entry)| {
            let entry = TokenEntry {
                access_token: entry
                    .get("accessToken")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                expires_at: entry.get("expiresAt").and_then(Value::as_f64),
                gated: entry.get("gated").and_then(Value::as_bool).unwrap_or(false),
            };
            (name.clone(), entry)
        })
        .collect())
}

#[derive(Default)]
struct TokenCache {
    stamp: Option<(SystemTime, u64)>,
    tokens: Arc<Tokens>,
    missing_logged: bool,
}

/// The token file, re-read when its (mtime, len) changes.
pub(crate) struct TokenStore {
    path: PathBuf,
    cache: Mutex<TokenCache>,
}

impl TokenStore {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            cache: Mutex::new(TokenCache::default()),
        }
    }

    /// A missing file means no tokens. An unreadable or invalid file keeps the
    /// last good contents, so a half-written file does not drop live tokens.
    pub(crate) fn tokens(&self) -> Arc<Tokens> {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let stamp = match std::fs::metadata(&self.path)
            .and_then(|meta| Ok((meta.modified()?, meta.len())))
        {
            Ok(stamp) => Some(stamp),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return cache.tokens.clone(),
        };
        match stamp {
            None => {
                if cache.stamp.is_some() || !cache.missing_logged {
                    log(
                        LogLevel::Warn,
                        format!(
                            "subscription-router: oauth tokens file {} not found, no Claude tokens",
                            self.path.display()
                        ),
                    );
                    cache.missing_logged = true;
                }
                cache.stamp = None;
                cache.tokens = Arc::default();
            }
            Some(stamp) if cache.stamp == Some(stamp) => {}
            Some(stamp) => {
                let parsed = std::fs::read(&self.path)
                    .map_err(|error| format!("{:?}", error.kind()))
                    .and_then(|bytes| parse_tokens(&bytes));
                match parsed {
                    Ok(tokens) => {
                        cache.tokens = Arc::new(tokens);
                        cache.stamp = Some(stamp);
                    }
                    Err(reason) => log(
                        LogLevel::Warn,
                        format!(
                            "subscription-router: oauth tokens file {} is unreadable, keeping previous tokens: {reason}",
                            self.path.display()
                        ),
                    ),
                }
                cache.missing_logged = false;
            }
        }
        cache.tokens.clone()
    }
}

/// Why a profile cannot serve a request. The string form is logged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ineligible {
    NoToken,
    Expired,
    /// Gated by usage, or gated with no status to prove it is open.
    Gated,
    Closed,
    /// Eligible, but no configured model starts its chain at this profile.
    NoChain,
}

impl Ineligible {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Ineligible::NoToken => "no-token",
            Ineligible::Expired => "expired",
            Ineligible::Gated => "gated",
            Ineligible::Closed => "closed",
            Ineligible::NoChain => "no-chain",
        }
    }
}

pub(crate) fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

/// The `Bearer` header value for `profile`, or why it cannot be used.
///
/// The token must be a non-expired Claude OAuth access token. A profile with a
/// usage cap (per the token file or the status row) is used only when the
/// status endpoint reports it gated and open; with no status it fails safe and
/// is skipped. An uncapped profile is skipped only if the endpoint closes it.
pub(crate) fn eligibility(
    profile: &str,
    tokens: &Tokens,
    status: Option<&Profiles>,
    now_ms: f64,
) -> std::result::Result<HeaderValue, Ineligible> {
    let entry = tokens.get(profile).ok_or(Ineligible::NoToken)?;
    let token = entry
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|token| token.starts_with(OAUTH_TOKEN_PREFIX))
        .ok_or(Ineligible::NoToken)?;
    if entry
        .expires_at
        .is_some_and(|expires_at| expires_at <= now_ms + EXPIRY_SKEW_MS)
    {
        return Err(Ineligible::Expired);
    }
    match status.and_then(|profiles| profiles.get(profile)) {
        Some(row) if entry.gated || row.gated == Some(true) => {
            if row.gated != Some(true) || row.open != Some(true) {
                return Err(Ineligible::Gated);
            }
        }
        Some(row) if row.open == Some(false) => return Err(Ineligible::Closed),
        Some(_) => {}
        None if entry.gated => return Err(Ineligible::Gated),
        None => {}
    }
    let mut value =
        HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| Ineligible::NoToken)?;
    value.set_sensitive(true);
    Ok(value)
}

/// How an OAuth model is served.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Target<'a> {
    /// Exactly one profile, with no fallback.
    Pin { profile: &'a str },
    /// A tier chain that starts at `oauthTierOrder[start]`.
    Tier { tier: Tier, start: usize },
}

/// The OAuth target `model` names, if any.
pub(crate) fn target<'a>(
    settings: &Settings,
    oauth: &'a OAuthSettings,
    model: &str,
) -> Option<Target<'a>> {
    if let Some(profile) = oauth.pin_models.get(model) {
        return Some(Target::Pin { profile });
    }
    let tier_of = |map: &HashMap<Tier, String>| {
        Tier::ALL
            .into_iter()
            .find(|tier| map.get(tier).is_some_and(|value| value == model))
    };
    if let Some(tier) = tier_of(&settings.oauth_tool_tier_models) {
        return Some(Target::Tier { tier, start: 0 });
    }
    tier_of(&oauth.secondary_tier_models).map(|tier| Target::Tier { tier, start: 1 })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Plan {
    /// Send to `model` (rewritten when it differs) with these internal headers.
    Inject {
        model: String,
        headers: Vec<(HeaderName, HeaderValue)>,
        /// Profiles that got a header, in chain order.
        used: Vec<String>,
        skipped: Vec<(String, Ineligible)>,
    },
    /// No profile can serve the tier: send to the non-OAuth tool tier model.
    Fallback {
        model: String,
        skipped: Vec<(String, Ineligible)>,
    },
    /// Nothing can serve the request.
    Unavailable {
        message: String,
        skipped: Vec<(String, Ineligible)>,
    },
}

/// Decides how `model` is served from the current tokens and status.
pub(crate) fn plan(
    settings: &Settings,
    oauth: &OAuthSettings,
    model: &str,
    target: Target<'_>,
    tokens: &Tokens,
    status: Option<&Profiles>,
    now_ms: f64,
) -> Plan {
    let header_for = |profile: &str| oauth.profile_headers.get(profile).cloned();
    match target {
        Target::Pin { profile } => match (
            eligibility(profile, tokens, status, now_ms),
            header_for(profile),
        ) {
            (Ok(value), Some(name)) => Plan::Inject {
                model: model.to_owned(),
                headers: vec![(name, value)],
                used: vec![profile.to_owned()],
                skipped: Vec::new(),
            },
            (result, _) => {
                let reason = result.err().unwrap_or(Ineligible::NoToken);
                Plan::Unavailable {
                    message: format!(
                        "Claude profile '{profile}' for model '{model}' is unavailable ({}). Retry later or use a different model.",
                        reason.as_str()
                    ),
                    skipped: vec![(profile.to_owned(), reason)],
                }
            }
        },
        Target::Tier { tier, start } => {
            let mut skipped = Vec::new();
            let mut eligible: Vec<(usize, &str, HeaderName, HeaderValue)> = Vec::new();
            for (index, profile) in oauth.tier_order.iter().enumerate().skip(start) {
                match (
                    eligibility(profile, tokens, status, now_ms),
                    header_for(profile),
                ) {
                    (Ok(value), Some(name)) => eligible.push((index, profile, name, value)),
                    (result, _) => {
                        skipped.push((profile.clone(), result.err().unwrap_or(Ineligible::NoToken)))
                    }
                }
            }
            let first = eligible.first().map(|(index, ..)| *index);
            // The model whose chain starts at the first eligible profile.
            let chain_model = match first {
                Some(index) if index == start => Some(model.to_owned()),
                Some(1) => oauth.secondary_tier_models.get(&tier).cloned(),
                _ => None,
            };
            if let Some(chain_model) = chain_model {
                let mut headers = Vec::with_capacity(eligible.len());
                let mut used = Vec::with_capacity(eligible.len());
                for (_, profile, name, value) in eligible {
                    used.push(profile.to_owned());
                    headers.push((name, value));
                }
                return Plan::Inject {
                    model: chain_model,
                    headers,
                    used,
                    skipped,
                };
            }
            for (_, profile, ..) in eligible {
                skipped.push((profile.to_owned(), Ineligible::NoChain));
            }
            match settings.tool_tier_models.get(&tier) {
                Some(fallback) => Plan::Fallback {
                    model: fallback.clone(),
                    skipped,
                },
                None => Plan::Unavailable {
                    message: format!(
                        "No Claude profile can serve model '{model}' and no fallback is configured for tier {}. Retry later.",
                        tier.as_str()
                    ),
                    skipped,
                },
            }
        }
    }
}

/// `existing` with the OAuth beta flag added once, keeping every other flag.
pub(crate) fn merge_beta(existing: Option<&str>) -> String {
    let mut flags: Vec<&str> = existing
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|flag| !flag.is_empty())
        .collect();
    if !flags.contains(&OAUTH_BETA) {
        flags.push(OAUTH_BETA);
    }
    flags.join(",")
}

/// `name:reason` pairs for logs.
pub(crate) fn describe_skipped(skipped: &[(String, Ineligible)]) -> String {
    skipped
        .iter()
        .map(|(profile, reason)| format!("{profile}:{}", reason.as_str()))
        .collect::<Vec<_>>()
        .join(",")
}
