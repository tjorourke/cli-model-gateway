//! Auth-expiry detection in the response phase, with deduplicated alerts.

use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use agentgateway_sdk::{LogLevel, ResponseContext, Result, log};
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::body::{ReplayBody, read_up_to};
use crate::config::Settings;
use crate::transport::{Origin, Outbound, Transport};

/// An alert whose webhook delivery failed is retried after this long.
const DELIVERY_RETRY_SECONDS: u64 = 60;
/// Longest `detail` sent in an alert.
const MAX_DETAIL_CHARS: usize = 240;
const STATE_VERSION: u32 = 1;

/// Dedup record for one backend/model that is failing authentication.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AlertState {
    pub backend: String,
    pub model: String,
    pub status: u16,
    pub detail: String,
    /// Unix seconds of the first failure since the last recovery.
    pub first_seen: u64,
    /// Unix seconds of the last alert that was raised.
    pub last_alert_at: u64,
    /// Whether that alert reached the webhook (or there is none to reach).
    pub delivered: bool,
    /// Failures seen since the last recovery.
    pub count: u64,
    // A late webhook completion must never acknowledge a new incident.
    #[serde(skip)]
    attempt: Arc<()>,
}

#[derive(Serialize)]
struct StateFileOut<'a> {
    version: u32,
    alerts: BTreeMap<&'a str, &'a AlertState>,
}

#[derive(Deserialize)]
struct StateFileIn {
    #[serde(default)]
    alerts: HashMap<String, AlertState>,
}

pub(crate) fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

/// Formats Unix seconds as an RFC 3339 UTC timestamp.
pub(crate) fn rfc3339(unix_seconds: u64) -> String {
    let days = unix_seconds / 86_400;
    let rest = unix_seconds % 86_400;
    // Civil-from-days (Howard Hinnant), for dates on or after 1970-01-01.
    let shifted = days + 719_468;
    let era = shifted / 146_097;
    let day_of_era = shifted % 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3_600,
        rest % 3_600 / 60,
        rest % 60
    )
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let mut temp = path.as_os_str().to_owned();
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    temp.push(format!(
        ".tmp.{}.{}.{}",
        std::process::id(),
        unix_now(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let temp = PathBuf::from(temp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temp)?;
    let written = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&temp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

fn load_states(path: &Path) -> HashMap<String, AlertState> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return HashMap::new(),
        Err(error) => {
            log(
                LogLevel::Warn,
                format!(
                    "subscription-router: alert state file {} is unreadable, starting empty: {error}",
                    path.display()
                ),
            );
            return HashMap::new();
        }
    };
    match serde_json::from_slice::<StateFileIn>(&bytes) {
        Ok(file) => file.alerts,
        Err(error) => {
            log(
                LogLevel::Warn,
                format!(
                    "subscription-router: alert state file {} is invalid, starting empty: {error}",
                    path.display()
                ),
            );
            HashMap::new()
        }
    }
}

/// One line of readable text from an error body: the JSON `error.message`
/// (or `error`/`message` string) when there is one, else the text itself.
fn excerpt(body: &[u8]) -> String {
    let text = String::from_utf8_lossy(body);
    let message = serde_json::from_slice::<Value>(body).ok().and_then(|json| {
        let error = json.get("error");
        error
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .or_else(|| error.and_then(Value::as_str))
            .or_else(|| json.get("message").and_then(Value::as_str))
            .map(str::to_owned)
    });
    let source = message.as_deref().unwrap_or(&text);
    let mut out = String::new();
    let mut pending_space = false;
    for ch in source.chars() {
        if ch.is_whitespace() || ch.is_control() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
        if out.chars().count() >= MAX_DETAIL_CHARS {
            break;
        }
    }
    out
}

fn is_event_stream(response: &ResponseContext) -> bool {
    response
        .header(&http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok().map(str::to_ascii_lowercase))
        .is_some_and(|value| value.contains("text/event-stream"))
}

pub(crate) struct AlertManager {
    webhook: Option<Uri>,
    webhook_authorization: Option<HeaderValue>,
    state_file: Option<PathBuf>,
    cooldown_seconds: u64,
    max_inspect_bytes: usize,
    /// Lowercase.
    keywords: Vec<String>,
    backend_property: Vec<String>,
    states: Mutex<HashMap<String, AlertState>>,
}

impl AlertManager {
    pub(crate) fn new(settings: &Settings) -> Self {
        let states = settings
            .alert_state_file
            .as_deref()
            .map(load_states)
            .unwrap_or_default();
        Self {
            webhook: settings.alert_webhook.clone(),
            webhook_authorization: settings.alert_webhook_authorization.clone(),
            state_file: settings.alert_state_file.clone(),
            cooldown_seconds: settings.alert_cooldown_seconds,
            max_inspect_bytes: settings.max_inspect_bytes,
            keywords: settings.auth_keywords.clone(),
            backend_property: settings.backend_property.clone(),
            states: Mutex::new(states),
        }
    }

    /// Writes the dedup state. Called with the lock held so files are written
    /// in the order the state changed; the write is small and rare.
    fn persist(&self, states: &HashMap<String, AlertState>) {
        let Some(path) = self.state_file.as_deref() else {
            return;
        };
        let file = StateFileOut {
            version: STATE_VERSION,
            alerts: states
                .iter()
                .map(|(key, state)| (key.as_str(), state))
                .collect(),
        };
        let result = serde_json::to_vec_pretty(&file)
            .map_err(std::io::Error::other)
            .and_then(|bytes| write_atomic(path, &bytes));
        if let Err(error) = result {
            log(
                LogLevel::Warn,
                format!(
                    "subscription-router: could not write alert state file {}: {error}",
                    path.display()
                ),
            );
        }
    }

    fn has_alerts(&self) -> bool {
        !self
            .states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
    }

    #[cfg(test)]
    pub(crate) fn snapshot(&self) -> HashMap<String, AlertState> {
        self.states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// The first configured keyword found in `body`, case-insensitively.
    pub(crate) fn matched_keyword(&self, body: &[u8]) -> Option<&str> {
        let text = String::from_utf8_lossy(body).to_lowercase();
        self.keywords
            .iter()
            .map(String::as_str)
            .find(|keyword| text.contains(keyword))
    }

    /// Records a failure and reports whether an alert is due for it: the first
    /// failure, one past the cooldown, or one whose last delivery failed.
    pub(crate) fn claim(&self, key: &str, failure: &AuthFailure, now: u64) -> Option<Arc<()>> {
        let mut states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        let due = match states.get_mut(key) {
            Some(state) => {
                state.count = state.count.saturating_add(1);
                let since = now.saturating_sub(state.last_alert_at);
                let due = if state.delivered {
                    self.cooldown_seconds > 0 && since >= self.cooldown_seconds
                } else {
                    since >= DELIVERY_RETRY_SECONDS
                };
                if due {
                    state.status = failure.status;
                    state.detail.clone_from(&failure.detail);
                    state.last_alert_at = now;
                    state.delivered = false;
                    state.attempt = Arc::new(());
                }
                due
            }
            None => {
                states.insert(
                    key.to_owned(),
                    AlertState {
                        backend: failure.backend.clone(),
                        model: failure.model.clone(),
                        status: failure.status,
                        detail: failure.detail.clone(),
                        first_seen: now,
                        last_alert_at: now,
                        delivered: false,
                        count: 1,
                        attempt: Arc::new(()),
                    },
                );
                true
            }
        };
        if due {
            self.persist(&states);
            return states.get(key).map(|state| state.attempt.clone());
        }
        None
    }

    pub(crate) fn mark_delivered(&self, key: &str, attempt: &Arc<()>) {
        let mut states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(state) = states.get_mut(key)
            && Arc::ptr_eq(&state.attempt, attempt)
            && !state.delivered
        {
            state.delivered = true;
            self.persist(&states);
        }
    }

    /// Forgets a backend/model that answered successfully again.
    pub(crate) fn recover(&self, key: &str) -> Option<AlertState> {
        let mut states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        let state = states.remove(key)?;
        self.persist(&states);
        Some(state)
    }

    fn backend_name(&self, response: &ResponseContext) -> String {
        let path: Vec<&str> = self.backend_property.iter().map(String::as_str).collect();
        let name = if path.is_empty() {
            None
        } else {
            match response.property(&path) {
                Ok(Some(value)) => value.as_str().map(str::to_owned),
                _ => None,
            }
        };
        name.filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| "unknown".to_owned())
    }

    /// Reads up to `max_inspect_bytes` of the response body and hands exactly
    /// what the upstream sent back to the host.
    async fn inspect(&self, response: &ResponseContext) -> Result<Bytes> {
        let mut stream = response.body();
        let buffered = read_up_to(&mut stream, self.max_inspect_bytes).await?;
        let data = Bytes::from(buffered.data);
        if buffered.complete {
            response.set_body_stream(ReplayBody::complete(data.clone(), buffered.trailers))?;
        } else {
            response.set_body_stream(ReplayBody::partial(
                data.clone(),
                buffered.overflow,
                stream,
            ))?;
        }
        Ok(data)
    }

    /// Looks at one upstream response: clears the alert on success, raises one
    /// on 401/403, or on 502/503 whose body names an expired login.
    ///
    /// Only a failure to restore an inspected body is returned as an error.
    pub(crate) async fn observe(
        &self,
        transport: &dyn Transport,
        response: &ResponseContext,
        status: StatusCode,
        model: Option<&str>,
    ) -> Result<()> {
        let model = model.unwrap_or("unknown");
        if status.is_success() {
            // Success bodies (and SSE streams) are never read.
            if status == StatusCode::OK && self.has_alerts() {
                let backend = self.backend_name(response);
                let key = alert_key(&backend, model);
                if let Some(state) = self.recover(&key) {
                    log(
                        LogLevel::Info,
                        format!(
                            "subscription-router: auth recovered for backend={backend} model={model} after {} failed request(s)",
                            state.count
                        ),
                    );
                }
            }
            return Ok(());
        }
        let code = status.as_u16();
        let always = matches!(code, 401 | 403);
        if !always && !matches!(code, 502 | 503) {
            return Ok(());
        }
        let body = if is_event_stream(response) {
            None
        } else {
            Some(self.inspect(response).await?)
        };
        let keyword = body.as_deref().and_then(|body| self.matched_keyword(body));
        if !always && keyword.is_none() {
            return Ok(());
        }
        let text = body.as_deref().map(excerpt).unwrap_or_default();
        let detail = match (keyword, text.is_empty()) {
            (Some(keyword), false) => format!("matched \"{keyword}\": {text}"),
            (Some(keyword), true) => format!("matched \"{keyword}\""),
            (None, false) => text,
            (None, true) => format!("HTTP {code}"),
        };
        let failure = AuthFailure {
            backend: self.backend_name(response),
            model: model.to_owned(),
            status: code,
            detail,
        };
        self.raise(transport, Origin::Response(response), failure, unix_now())
            .await;
        Ok(())
    }

    /// Alerts once per backend/model until it recovers. Never fails the response.
    pub(crate) async fn raise(
        &self,
        transport: &dyn Transport,
        origin: Origin<'_>,
        failure: AuthFailure,
        now: u64,
    ) {
        let key = failure.key();
        let Some(attempt) = self.claim(&key, &failure, now) else {
            return;
        };
        log(
            LogLevel::Warn,
            format!(
                "subscription-router: auth expiry detected for backend={} model={} status={}: {}",
                failure.backend, failure.model, failure.status, failure.detail
            ),
        );
        let Some(webhook) = self.webhook.as_ref() else {
            self.mark_delivered(&key, &attempt);
            return;
        };
        let payload = serde_json::json!({
            "event": "auth_expiry",
            "backend": failure.backend,
            "model": failure.model,
            "status": failure.status,
            "detail": failure.detail,
            "timestamp": rfc3339(now),
        });
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        if let Some(authorization) = &self.webhook_authorization {
            headers.insert(http::header::AUTHORIZATION, authorization.clone());
        }
        let call = Outbound {
            method: Method::POST,
            uri: webhook.clone(),
            headers,
            body: payload.to_string().into_bytes(),
        };
        // The lock is not held here: `claim` already marked this alert as taken.
        // A successful status acknowledges delivery even for a large or streaming reply.
        match transport.send(origin, call, 0).await {
            Ok(reply) if (200..300).contains(&reply.status) => self.mark_delivered(&key, &attempt),
            Ok(reply) => log(
                LogLevel::Warn,
                format!(
                    "subscription-router: alert webhook answered HTTP {}, will retry",
                    reply.status
                ),
            ),
            Err(_) => log(
                LogLevel::Warn,
                "subscription-router: alert webhook failed, will retry",
            ),
        }
    }
}

/// An upstream response that means a backend's login has expired.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AuthFailure {
    pub backend: String,
    pub model: String,
    pub status: u16,
    pub detail: String,
}

// Escape the delimiter in the backend while keeping ordinary persisted keys stable.
fn alert_key(backend: &str, model: &str) -> String {
    let backend = backend.replace('%', "%25").replace('/', "%2F");
    format!("{backend}/{model}")
}

impl AuthFailure {
    pub(crate) fn key(&self) -> String {
        alert_key(&self.backend, &self.model)
    }
}
