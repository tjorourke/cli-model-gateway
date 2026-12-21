//! Subscription quota gating: a polled profile-status cache and a local cap file.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};

use agentgateway_sdk::{Error, LogLevel, Result, log};
use http::{HeaderMap, HeaderValue, Method, Uri};
use serde::Deserialize;
use serde_json::Value;

use crate::config::{Settings, Tier};
use crate::transport::{Origin, Outbound, Transport};

/// Largest status response that is read.
const MAX_STATUS_BYTES: usize = 1024 * 1024;
/// OAuth gating reuses a snapshot this many TTLs old while another request refreshes it.
const OAUTH_SNAPSHOT_TTLS: u32 = 4;

/// One subscription profile as reported by the status endpoint.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ProfileStatus {
    pub open: Option<bool>,
    /// True when the bridge enforces a usage cap on the profile, so `open` is meaningful.
    pub gated: Option<bool>,
    pub five_hour_pct: Option<f64>,
    pub seven_day_pct: Option<f64>,
}

impl ProfileStatus {
    /// Closed, or at/above `max_usage_pct` in either window.
    pub(crate) fn exhausted(&self, max_usage_pct: f64) -> bool {
        self.open == Some(false)
            || self.five_hour_pct.is_some_and(|pct| pct >= max_usage_pct)
            || self.seven_day_pct.is_some_and(|pct| pct >= max_usage_pct)
    }
}

pub(crate) type Profiles = HashMap<String, ProfileStatus>;

/// Parses a status payload: `{"profiles": [...]}`, a bare array of profiles
/// with a `name`, or a `name -> profile` object.
pub(crate) fn parse_profiles(bytes: &[u8]) -> Result<Profiles> {
    let mut root: Value = serde_json::from_slice(bytes)
        .map_err(|error| Error::msg(format!("status response is not JSON: {error}")))?;
    if let Some(inner) = root.get_mut("profiles") {
        root = inner.take();
    }
    let mut profiles = Profiles::new();
    match root {
        Value::Array(items) => {
            for item in items {
                let Some(name) = item.get("name").and_then(Value::as_str).map(str::to_owned) else {
                    return Err(Error::msg("status response has a profile without a name"));
                };
                let status = serde_json::from_value(item)
                    .map_err(|error| Error::msg(format!("profile {name} is malformed: {error}")))?;
                profiles.insert(name, status);
            }
        }
        Value::Object(map) => {
            for (name, item) in map {
                let status = serde_json::from_value(item)
                    .map_err(|error| Error::msg(format!("profile {name} is malformed: {error}")))?;
                profiles.insert(name, status);
            }
        }
        _ => return Err(Error::msg("status response has no profile list")),
    }
    Ok(profiles)
}

/// Contents of the local quota file:
/// `{"cappedModels": {"super-high": "manual cap"}, "maxUsagePct": 95}`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct QuotaFileState {
    capped_models: HashMap<String, Value>,
    max_usage_pct: Option<f64>,
}

impl QuotaFileState {
    /// The reason `key` is capped. `null` and `false` entries are not caps.
    fn cap_reason(&self, key: &str) -> Option<String> {
        match self.capped_models.get(key)? {
            Value::Null | Value::Bool(false) => None,
            Value::String(reason) if !reason.trim().is_empty() => Some(reason.clone()),
            _ => Some("capped".to_owned()),
        }
    }

    fn max_usage_pct(&self) -> Option<f64> {
        self.max_usage_pct.filter(|pct| *pct > 0.0 && *pct <= 100.0)
    }
}

/// Why a request was gated. The string form is the response header value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateReason {
    ManualCap,
    ProfilesExhausted,
    /// No gateway-owned Claude profile can serve an OAuth model.
    OAuthProfileUnavailable,
}

impl GateReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            GateReason::ManualCap => "manual-cap",
            GateReason::ProfilesExhausted => "profiles-exhausted",
            GateReason::OAuthProfileUnavailable => "oauth-profile-unavailable",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateDecision {
    pub reason: GateReason,
    pub message: String,
}

#[derive(Default)]
struct RemoteState {
    /// When the last poll finished, successful or not.
    polled_at: Option<Instant>,
    /// `None` until a poll succeeds, and again after one fails.
    profiles: Option<Arc<Profiles>>,
}

#[derive(Default)]
struct FileCache {
    stamp: Option<(SystemTime, u64)>,
    state: Arc<QuotaFileState>,
    missing_logged: bool,
}

/// Releases the single-flight flag however the refresh ends, including when
/// the request future is dropped mid-poll.
pub(crate) struct RefreshGuard<'a>(&'a AtomicBool);

impl<'a> RefreshGuard<'a> {
    pub(crate) fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self(flag))
    }
}

impl Drop for RefreshGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub(crate) struct QuotaGate {
    status_url: Option<Uri>,
    ttl: Duration,
    file_path: Option<PathBuf>,
    max_usage_pct: f64,
    model_profiles: HashMap<String, Vec<String>>,
    pub(crate) refreshing: AtomicBool,
    remote: RwLock<RemoteState>,
    file: Mutex<FileCache>,
}

impl QuotaGate {
    pub(crate) fn new(settings: &Settings) -> Self {
        Self {
            status_url: settings.quota_status_url.clone(),
            ttl: settings.quota_ttl,
            file_path: settings.quota_file.clone(),
            max_usage_pct: settings.max_usage_pct,
            model_profiles: settings.model_profiles.clone(),
            refreshing: AtomicBool::new(false),
            remote: RwLock::new(RemoteState::default()),
            file: Mutex::new(FileCache::default()),
        }
    }

    /// True when gating can never apply, so callers can skip the work.
    pub(crate) fn is_noop(&self) -> bool {
        self.file_path.is_none() && (self.status_url.is_none() || self.model_profiles.is_empty())
    }

    pub(crate) fn is_stale(&self) -> bool {
        let remote = self.remote.read().unwrap_or_else(|e| e.into_inner());
        remote
            .polled_at
            .is_none_or(|polled_at| polled_at.elapsed() >= self.ttl)
    }

    /// Polls the status endpoint if the cache is stale and no other request is
    /// already doing so. Concurrent requests fail open until a fresh snapshot is available.
    pub(crate) async fn refresh_if_stale(&self, transport: &dyn Transport, origin: Origin<'_>) {
        if !self.model_profiles.is_empty() {
            self.poll_if_stale(transport, origin).await;
        }
    }

    async fn poll_if_stale(&self, transport: &dyn Transport, origin: Origin<'_>) {
        let Some(url) = self.status_url.as_ref() else {
            return;
        };
        if !self.is_stale() {
            return;
        }
        let Some(_guard) = RefreshGuard::acquire(&self.refreshing) else {
            return;
        };
        // Another request may have finished a poll before the flag was taken.
        if !self.is_stale() {
            return;
        }
        let result = Self::fetch(transport, origin, url).await;
        self.ingest(result);
    }

    async fn fetch(transport: &dyn Transport, origin: Origin<'_>, url: &Uri) -> Result<Profiles> {
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::ACCEPT,
            HeaderValue::from_static("application/json"),
        );
        let call = Outbound {
            method: Method::GET,
            uri: url.clone(),
            headers,
            body: Vec::new(),
        };
        let response = transport.send(origin, call, MAX_STATUS_BYTES).await?;
        if !(200..300).contains(&response.status) {
            return Err(Error::msg(format!("HTTP {}", response.status)));
        }
        parse_profiles(&response.body)
    }

    /// Stores a poll result. A failure drops the snapshot so traffic is allowed
    /// (fail-open) and is retried after the TTL.
    pub(crate) fn ingest(&self, result: Result<Profiles>) {
        let profiles = match result {
            Ok(profiles) => Some(Arc::new(profiles)),
            Err(error) => {
                log(
                    LogLevel::Warn,
                    format!(
                        "subscription-router: quota status poll failed, allowing traffic: {error:#}"
                    ),
                );
                None
            }
        };
        let mut remote = self.remote.write().unwrap_or_else(|e| e.into_inner());
        remote.polled_at = Some(Instant::now());
        remote.profiles = profiles;
    }

    fn snapshot(&self) -> Option<Arc<Profiles>> {
        let remote = self.remote.read().unwrap_or_else(|e| e.into_inner());
        if remote.polled_at?.elapsed() >= self.ttl {
            return None;
        }
        remote.profiles.clone()
    }

    /// Profile status for OAuth gating, polling when stale even if no
    /// `modelProfiles` are configured. `None` when there is no status URL, the
    /// last poll failed, or the snapshot is too old to trust.
    pub(crate) async fn oauth_status(
        &self,
        transport: &dyn Transport,
        origin: Origin<'_>,
    ) -> Option<Arc<Profiles>> {
        self.status_url.as_ref()?;
        self.poll_if_stale(transport, origin).await;
        let remote = self.remote.read().unwrap_or_else(|e| e.into_inner());
        if remote.polled_at?.elapsed() >= self.ttl.saturating_mul(OAUTH_SNAPSHOT_TTLS) {
            return None;
        }
        remote.profiles.clone()
    }

    /// Current quota file contents, re-read when its (mtime, len) changes.
    ///
    /// A missing file means no caps. An unreadable or invalid file keeps the
    /// last good contents, so a half-written file does not drop a manual cap.
    fn file_state(&self) -> Arc<QuotaFileState> {
        let Some(path) = self.file_path.as_ref() else {
            return Arc::default();
        };
        let mut cache = self.file.lock().unwrap_or_else(|e| e.into_inner());
        let stamp =
            match std::fs::metadata(path).and_then(|meta| Ok((meta.modified()?, meta.len()))) {
                Ok(stamp) => Some(stamp),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return cache.state.clone(),
            };
        match stamp {
            None => {
                if cache.stamp.is_some() || !cache.missing_logged {
                    log(
                        LogLevel::Info,
                        format!(
                            "subscription-router: quota file {} not found, no manual caps",
                            path.display()
                        ),
                    );
                    cache.missing_logged = true;
                }
                cache.stamp = None;
                cache.state = Arc::default();
            }
            Some(stamp) if cache.stamp == Some(stamp) => {}
            Some(stamp) => {
                let parsed = std::fs::read(path)
                    .map_err(Error::from)
                    .and_then(|bytes| Ok(serde_json::from_slice::<QuotaFileState>(&bytes)?));
                match parsed {
                    Ok(state) => {
                        cache.state = Arc::new(state);
                        cache.stamp = Some(stamp);
                    }
                    Err(error) => log(
                        LogLevel::Warn,
                        format!(
                            "subscription-router: quota file {} is unreadable, keeping previous caps: {error:#}",
                            path.display()
                        ),
                    ),
                }
                cache.missing_logged = false;
            }
        }
        cache.state.clone()
    }

    /// Decides whether `model` (and the tier it was routed to) is out of quota.
    pub(crate) async fn check(
        &self,
        model: &str,
        tier: Option<Tier>,
        transport: &dyn Transport,
        origin: Origin<'_>,
    ) -> Option<GateDecision> {
        let tier = tier.map(Tier::as_str);
        let file = self.file_state();
        for key in [Some(model), tier.filter(|tier| *tier != model)]
            .into_iter()
            .flatten()
        {
            if let Some(reason) = file.cap_reason(key) {
                return Some(GateDecision {
                    reason: GateReason::ManualCap,
                    message: format!(
                        "Subscription quota for model '{model}' is capped ({key}: {reason}). Retry later or use a different model."
                    ),
                });
            }
        }

        let names = self
            .model_profiles
            .get(model)
            .or_else(|| tier.and_then(|tier| self.model_profiles.get(tier)))
            .filter(|names| !names.is_empty())?;
        // Manual caps and unmapped models never need to wait for telemetry.
        self.refresh_if_stale(transport, origin).await;
        let profiles = self.snapshot()?;
        let max_usage_pct = file.max_usage_pct().unwrap_or(self.max_usage_pct);
        // A profile the endpoint did not report is unknown, which is not exhausted.
        let all_exhausted = names.iter().all(|name| {
            profiles
                .get(name)
                .is_some_and(|profile| profile.exhausted(max_usage_pct))
        });
        all_exhausted.then(|| GateDecision {
            reason: GateReason::ProfilesExhausted,
            message: format!(
                "Subscription quota exhausted for model '{model}': every profile ({}) is closed or at/above {max_usage_pct}% usage. Retry later.",
                names.join(", ")
            ),
        })
    }
}
