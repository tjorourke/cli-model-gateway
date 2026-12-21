//! subscription-router: a native Solo Enterprise for agentgateway plugin.
//!
//! - **Auto tier routing.** `POST /v1/chat/completions` and `/v1/responses`
//!   with `"model": "auto"` are rewritten to a tier model, picked from
//!   `X-Task-Kind`, then `X-Caller`, then the size and shape of the prompt.
//! - **Quota gating.** A request whose model or tier is capped (quota file) or
//!   whose subscription profiles are all exhausted (polled status endpoint)
//!   gets an OpenAI-style 503 instead of reaching a backend.
//! - **Native OAuth injection.** Pinned and OAuth-tier models get each
//!   eligible gateway-owned Claude profile's token in an internal header that
//!   the model's request transformation turns into `authorization`. Tiers whose
//!   first profile is out move to the next profile's chain or the tool tier.
//! - **Auth-expiry alerts.** A 401/403, or a 502/503 that names an expired
//!   login, raises one alert per backend/model until that pair answers 200.
//!
//! Bodies are read up to a limit and always handed back byte for byte unless
//! the model is rewritten. Every setting has a default, so `{}` is valid.

#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::indexing_slicing
    )
)]

use std::sync::Arc;

use agentgateway_sdk::{
    DirectBody, Error, Header, HttpPlugin, HttpPluginFactory, HttpRequestAction, LogLevel,
    RequestContext, ResponseAction, ResponseContext, ResponsePhase, Result, async_trait,
    export_plugin, log,
};
use bytes::Bytes;
use http::header::{CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER};
use http::{HeaderName, HeaderValue, Method};
use serde_json::Value;

mod alerts;
mod body;
pub mod config;
mod oauth;
mod quota;
mod routing;
mod timeout;
mod transport;

use alerts::AlertManager;
use body::{Buffered, ModelProbe, ReplayBody, probe_model, read_up_to, splice_model};
use config::{Config, Settings, Tier, is_oauth_header};
use oauth::{Plan, TokenStore};
use quota::{GateDecision, GateReason, QuotaGate};
use routing::{has_tools, prompt_stats, select_tier};
use transport::{HostTransport, Origin, Transport};

/// Plugin instance name assumed for metadata lookups (`<name>.gated`).
const PLUGIN_NAME: &str = "subscription-router";
const AUTO_MODEL: &str = "auto";

const TASK_KIND_HEADER: HeaderName = HeaderName::from_static("x-task-kind");
const CALLER_HEADER: HeaderName = HeaderName::from_static("x-caller");
const AUTHORIZATION_HEADER: HeaderName = HeaderName::from_static("authorization");
const X_API_KEY_HEADER: HeaderName = HeaderName::from_static("x-api-key");
const ANTHROPIC_KEY_PREFIX: &str = "sk-ant-";
const ANTHROPIC_BETA_HEADER: HeaderName = HeaderName::from_static("anthropic-beta");
const ANTHROPIC_VERSION_HEADER: HeaderName = HeaderName::from_static("anthropic-version");
/// Set on the upstream request and on the response of an auto-routed request.
const TIER_HEADER: HeaderName = HeaderName::from_static("x-subscription-router-tier");
/// Marks a 503 that this plugin produced.
const GATED_HEADER: HeaderName = HeaderName::from_static("x-subscription-router-gated");

pub struct SubscriptionRouter {
    settings: Settings,
    quota: QuotaGate,
    alerts: AlertManager,
    /// `Some` when native OAuth injection is configured.
    oauth_tokens: Option<TokenStore>,
    transport: Arc<dyn Transport>,
}

/// State carried from the request phase into the response phase.
#[derive(Debug, Default)]
pub struct ResponseState {
    /// The tier an `auto` request was routed to.
    tier: Option<Tier>,
    /// The model sent upstream, when the body was inspected and named one.
    model: Option<String>,
}

impl SubscriptionRouter {
    fn with_transport(settings: Settings, transport: Arc<dyn Transport>) -> Self {
        Self {
            quota: QuotaGate::new(&settings),
            alerts: AlertManager::new(&settings),
            oauth_tokens: settings
                .oauth
                .as_ref()
                .map(|oauth| TokenStore::new(oauth.tokens_file.clone())),
            settings,
            transport,
        }
    }

    /// POST to one of the configured route paths.
    fn is_routed(&self, request: &RequestContext) -> bool {
        if request.method() != Some(Method::POST) {
            return false;
        }
        let Some(path) = request.path() else {
            return false;
        };
        let path = path.path().trim_end_matches('/');
        self.settings
            .route_paths
            .iter()
            .any(|route| path.ends_with(route.as_str()))
    }

    fn gated_response(
        &self,
        decision: &GateDecision,
        tier: Option<Tier>,
    ) -> HttpRequestAction<ResponseState> {
        let body = match decision.reason {
            // Claude clients read Anthropic's error envelope.
            GateReason::OAuthProfileUnavailable => serde_json::json!({
                "type": "error",
                "error": {
                    "type": "api_error",
                    "message": decision.message,
                    "code": "claude_profile_unavailable",
                }
            }),
            GateReason::ManualCap | GateReason::ProfilesExhausted => serde_json::json!({
                "error": {
                    "message": decision.message,
                    "type": "insufficient_quota",
                    "param": null,
                    "code": "subscription_quota_exceeded",
                }
            }),
        };
        let mut headers = vec![
            Header::new(CONTENT_TYPE, HeaderValue::from_static("application/json")),
            Header::new(RETRY_AFTER, self.settings.retry_after.clone()),
            Header::new(
                GATED_HEADER,
                HeaderValue::from_static(decision.reason.as_str()),
            ),
        ];
        if let Some(tier) = tier {
            headers.push(Header::new(
                TIER_HEADER,
                HeaderValue::from_static(tier.as_str()),
            ));
        }
        HttpRequestAction::DirectResponse {
            status: 503,
            headers,
            body: DirectBody::from(body.to_string()),
        }
    }
}

impl HttpPluginFactory for SubscriptionRouter {
    fn new(config: Value) -> Result<Self> {
        // The gateway passes `null` when the plugin has no `config:` block.
        let config: Config = if config.is_null() {
            Config::default()
        } else {
            serde_json::from_value(config).map_err(|error| {
                Error::msg(format!("invalid subscription-router config: {error}"))
            })?
        };
        let settings = Settings::from_config(config, |name| std::env::var(name).ok())?;
        let transport = Arc::new(HostTransport {
            timeout: settings.callout_timeout,
        });
        Ok(Self::with_transport(settings, transport))
    }
}

fn header_text(request: &RequestContext, name: &HeaderName) -> Option<String> {
    request
        .header(name)
        .and_then(|value| value.to_str().ok().map(str::to_owned))
}

/// True when the client supplied an Anthropic OAuth token or API key (`sk-ant-...`).
fn has_anthropic_auth(request: &RequestContext) -> bool {
    if let Some(key) = header_text(request, &X_API_KEY_HEADER)
        && key.trim().starts_with(ANTHROPIC_KEY_PREFIX)
    {
        return true;
    }
    if let Some(auth) = header_text(request, &AUTHORIZATION_HEADER) {
        let trimmed = auth.trim();
        let bearer = trimmed
            .get(..7)
            .filter(|prefix| prefix.eq_ignore_ascii_case("bearer "))
            .and_then(|_| trimmed.get(7..))
            .map(str::trim);
        if let Some(token) = bearer
            && token.starts_with(ANTHROPIC_KEY_PREFIX)
        {
            return true;
        }
    }
    false
}

/// Removes every internal OAuth header the client sent, so a client can never
/// choose the account token a backend receives.
fn strip_internal_headers(request: &RequestContext, settings: &Settings) -> Result<()> {
    let mut names: Vec<HeaderName> = request
        .headers()
        .map(|(name, _)| name)
        .filter(|name| is_oauth_header(name.as_str()))
        .collect();
    if let Some(oauth) = settings.oauth.as_ref() {
        // Covers hosts that cannot iterate headers.
        names.extend(oauth.profile_headers.values().cloned());
    }
    names.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    names.dedup();
    for name in names {
        if request.header(&name).is_some() {
            request.remove_header(name)?;
        }
    }
    Ok(())
}

fn declared_length(request: &RequestContext) -> Option<u64> {
    header_text(request, &CONTENT_LENGTH)?.trim().parse().ok()
}

fn proceed(state: ResponseState) -> HttpRequestAction<ResponseState> {
    HttpRequestAction::Continue {
        response: ResponsePhase::Run(state),
    }
}

/// Metadata is for access logs and CEL; a host that rejects it changes nothing.
fn note<T: serde::Serialize + ?Sized>(request: &RequestContext, key: &str, value: &T) {
    let _ = request.set_metadata(key, value);
}

#[async_trait]
impl HttpPlugin for SubscriptionRouter {
    type ResponseState = ResponseState;

    async fn on_request(
        &self,
        request: RequestContext,
    ) -> Result<HttpRequestAction<Self::ResponseState>> {
        let mut state = ResponseState::default();
        strip_internal_headers(&request, &self.settings)?;
        if !self.is_routed(&request) {
            return Ok(proceed(state));
        }
        let limit = self.settings.max_body_bytes;
        // A body that declares itself too large is not read at all.
        if declared_length(&request).is_some_and(|length| length > limit as u64) {
            return Ok(proceed(state));
        }

        let mut stream = request.body();
        let buffered = read_up_to(&mut stream, limit).await?;
        if !buffered.complete {
            // Over the limit: replay what was read, then the rest of the stream.
            request.set_body_stream(ReplayBody::partial(
                Bytes::from(buffered.data),
                buffered.overflow,
                stream,
            ))?;
            return Ok(proceed(state));
        }
        drop(stream);
        let Buffered { data, trailers, .. } = buffered;

        let mut rewritten: Option<Vec<u8>> = None;
        let mut tier: Option<Tier> = None;
        let mut model: Option<String> = None;
        let mut used_tool_tier = false;
        match probe_model(&data) {
            ModelProbe::Model { value, span } => {
                fn parse_body<'a>(
                    cache: &'a mut Option<Option<Value>>,
                    data: &[u8],
                ) -> Option<&'a Value> {
                    cache
                        .get_or_insert_with(|| serde_json::from_slice::<Value>(data).ok())
                        .as_ref()
                }
                let mut parsed_body: Option<Option<Value>> = None;
                let req_has_tools = |cache: &mut Option<Option<Value>>| -> bool {
                    self.settings.has_tool_tier_routing()
                        && parse_body(cache, &data).is_some_and(has_tools)
                };

                if value.trim().eq_ignore_ascii_case(AUTO_MODEL) {
                    let task_kind = header_text(&request, &TASK_KIND_HEADER);
                    let caller = header_text(&request, &CALLER_HEADER);
                    let (selected, source) = select_tier(
                        &self.settings,
                        task_kind.as_deref(),
                        caller.as_deref(),
                        || {
                            parse_body(&mut parsed_body, &data)
                                .map(prompt_stats)
                                .unwrap_or_default()
                        },
                    );
                    let tools = req_has_tools(&mut parsed_body);
                    let auth = tools && has_anthropic_auth(&request);
                    let (target, tool_routed) = self.settings.target_for_tier(selected, tools, auth);
                    if let Some(body) = splice_model(&data, span, target) {
                        rewritten = Some(body);
                        tier = Some(selected);
                        used_tool_tier = tool_routed;
                        model = Some(target.to_owned());
                        state.tier = Some(selected);
                        note(&request, "tier", selected.as_str());
                        note(&request, "tierSource", source.as_str());
                        if tool_routed {
                            note(&request, "toolRouted", &true);
                        }
                        log!(
                            LogLevel::Debug,
                            "subscription-router: auto -> {target} (tier {}, by {}, tools={tool_routed})",
                            selected.as_str(),
                            source.as_str()
                        );
                    }
                } else if let Some(alias_tier) = self.settings.resolve_model_alias(&value) {
                    let tools = req_has_tools(&mut parsed_body);
                    let auth = tools && has_anthropic_auth(&request);
                    let (target, tool_routed) =
                        self.settings.target_for_tier(alias_tier, tools, auth);
                    if let Some(body) = splice_model(&data, span, target) {
                        rewritten = Some(body);
                        tier = Some(alias_tier);
                        used_tool_tier = tool_routed;
                        model = Some(target.to_owned());
                        state.tier = Some(alias_tier);
                        note(&request, "tier", alias_tier.as_str());
                        note(&request, "tierSource", "alias");
                        if tool_routed {
                            note(&request, "toolRouted", &true);
                        }
                        log!(
                            LogLevel::Debug,
                            "subscription-router: alias {value} -> {target} (tier {}, tools={tool_routed})",
                            alias_tier.as_str()
                        );
                    }
                } else if let Some(explicit_tier) = self.settings.tier_models.tier_for_model(&value) {
                    let tools = req_has_tools(&mut parsed_body);
                    let auth = tools && has_anthropic_auth(&request);
                    let (target, tool_routed) =
                        self.settings.target_for_tier(explicit_tier, tools, auth);
                    if target != value
                        && let Some(body) = splice_model(&data, span, target)
                    {
                        rewritten = Some(body);
                        tier = Some(explicit_tier);
                        used_tool_tier = tool_routed;
                        model = Some(target.to_owned());
                        state.tier = Some(explicit_tier);
                        note(&request, "tier", explicit_tier.as_str());
                        note(&request, "tierSource", "tier-tools");
                        if tool_routed {
                            note(&request, "toolRouted", &true);
                        }
                        log!(
                            LogLevel::Debug,
                            "subscription-router: tier {value} -> {target} (tools={tool_routed})"
                        );
                    } else {
                        tier = Some(explicit_tier);
                        model = Some(value);
                    }
                } else {
                    model = Some(value);
                }
            }
            ModelProbe::NoModel | ModelProbe::NotJson => {}
        }

        if let Some(model) = model.as_deref() {
            note(&request, "model", model);
            let quota_tier = if used_tool_tier { None } else { tier };
            if !self.quota.is_noop()
                && let Some(decision) = self
                    .quota
                    .check(
                        model,
                        quota_tier,
                        self.transport.as_ref(),
                        Origin::Request(&request),
                    )
                    .await
            {
                // Request state for logs and for the response phase.
                note(&request, "gated", &true);
                note(&request, "gateReason", decision.reason.as_str());
                log(
                    LogLevel::Info,
                    format!(
                        "subscription-router: gated model={model} reason={}",
                        decision.reason.as_str()
                    ),
                );
                return Ok(self.gated_response(&decision, state.tier));
            }
        }

        if let Some(current) = model.clone()
            && let Some(oauth) = self.settings.oauth.as_ref()
            && let Some(tokens) = self.oauth_tokens.as_ref()
            && let Some(target) = oauth::target(&self.settings, oauth, &current)
        {
            let status = self
                .quota
                .oauth_status(self.transport.as_ref(), Origin::Request(&request))
                .await;
            let plan = oauth::plan(
                &self.settings,
                oauth,
                &current,
                target,
                &tokens.tokens(),
                status.as_deref(),
                oauth::now_ms(),
            );
            // The client's own credentials never reach a gateway-owned account
            // or its fallbacks.
            request.remove_header(AUTHORIZATION_HEADER)?;
            request.remove_header(X_API_KEY_HEADER)?;
            let next = match plan {
                Plan::Unavailable { message, skipped } => {
                    note(&request, "gated", &true);
                    note(
                        &request,
                        "gateReason",
                        GateReason::OAuthProfileUnavailable.as_str(),
                    );
                    log(
                        LogLevel::Info,
                        format!(
                            "subscription-router: oauth unavailable model={current} skipped=[{}]",
                            oauth::describe_skipped(&skipped)
                        ),
                    );
                    let decision = GateDecision {
                        reason: GateReason::OAuthProfileUnavailable,
                        message,
                    };
                    return Ok(self.gated_response(&decision, state.tier));
                }
                Plan::Fallback {
                    model: next,
                    skipped,
                } => {
                    note(&request, "oauthFallback", &true);
                    log(
                        LogLevel::Info,
                        format!(
                            "subscription-router: oauth fallback model={current} -> {next} skipped=[{}]",
                            oauth::describe_skipped(&skipped)
                        ),
                    );
                    next
                }
                Plan::Inject {
                    model: next,
                    headers,
                    used,
                    skipped,
                } => {
                    let beta = request
                        .header_all(&ANTHROPIC_BETA_HEADER)
                        .iter()
                        .filter_map(|value| value.to_str().ok())
                        .collect::<Vec<_>>()
                        .join(",");
                    let beta = HeaderValue::from_str(&oauth::merge_beta(Some(&beta)))
                        .map_err(|_| Error::msg("invalid anthropic-beta header"))?;
                    request.set_header(ANTHROPIC_BETA_HEADER, beta)?;
                    if request.header(&ANTHROPIC_VERSION_HEADER).is_none() {
                        request.set_header(
                            ANTHROPIC_VERSION_HEADER,
                            HeaderValue::from_static(oauth::DEFAULT_ANTHROPIC_VERSION),
                        )?;
                    }
                    for (name, value) in headers {
                        request.set_header(name, value)?;
                    }
                    note(&request, "oauthProfiles", &used);
                    log(
                        LogLevel::Info,
                        format!(
                            "subscription-router: oauth model={current} -> {next} profiles=[{}] skipped=[{}]",
                            used.join(","),
                            oauth::describe_skipped(&skipped)
                        ),
                    );
                    next
                }
            };
            if next != current {
                let body = rewritten.as_deref().unwrap_or(&data);
                if let ModelProbe::Model { span, .. } = probe_model(body)
                    && let Some(body) = splice_model(body, span, &next)
                {
                    rewritten = Some(body);
                    note(&request, "model", next.as_str());
                    model = Some(next);
                }
            }
        }
        state.model = model;

        match rewritten {
            Some(body) => {
                let length = body.len() as u64;
                request.set_body_stream(ReplayBody::complete(Bytes::from(body), trailers))?;
                if request.header(&CONTENT_LENGTH).is_some()
                    && request
                        .set_header(CONTENT_LENGTH, HeaderValue::from(length))
                        .is_err()
                {
                    // A stale length would truncate or stall the upstream request.
                    request.remove_header(CONTENT_LENGTH)?;
                }
                if let Some(tier) = state.tier {
                    let _ =
                        request.set_header(TIER_HEADER, HeaderValue::from_static(tier.as_str()));
                }
            }
            None => {
                request.set_body_stream(ReplayBody::complete(Bytes::from(data), trailers))?;
            }
        }
        Ok(proceed(state))
    }

    async fn on_response(
        &self,
        state: Self::ResponseState,
        response: ResponseContext,
    ) -> Result<ResponseAction> {
        if let Some(tier) = state.tier
            && let Err(error) =
                response.set_header(TIER_HEADER, HeaderValue::from_static(tier.as_str()))
        {
            log(
                LogLevel::Warn,
                format!("subscription-router: could not set the tier header: {error:#}"),
            );
        }
        let Some(status) = response.status() else {
            return Ok(ResponseAction::Continue);
        };
        // Our own gated 503 is not an upstream failure.
        let gated_header = response.header(&GATED_HEADER).is_some();
        let gated_state = matches!(
            response.property(&[PLUGIN_NAME, "gated"]),
            Ok(Some(value)) if value.as_bool() == Some(true)
        );
        if status.as_u16() == 503 && (gated_header || gated_state) {
            return Ok(ResponseAction::Continue);
        }
        self.alerts
            .observe(
                self.transport.as_ref(),
                &response,
                status,
                state.model.as_deref(),
            )
            .await?;
        Ok(ResponseAction::Continue)
    }
}

export_plugin!(SubscriptionRouter, name = "subscription-router", factory);

#[cfg(test)]
mod tests;
