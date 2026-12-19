//! subscription-router: a native Solo Enterprise for agentgateway plugin.
//!
//! - **Auto tier routing.** `POST /v1/chat/completions` and `/v1/responses`
//!   with `"model": "auto"` are rewritten to a tier model, picked from
//!   `X-Task-Kind`, then `X-Caller`, then the size and shape of the prompt.
//! - **Quota gating.** A request whose model or tier is capped (quota file) or
//!   whose subscription profiles are all exhausted (polled status endpoint)
//!   gets an OpenAI-style 503 instead of reaching a backend.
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
mod quota;
mod routing;
mod timeout;
mod transport;

use alerts::AlertManager;
use body::{Buffered, ModelProbe, ReplayBody, probe_model, read_up_to, splice_model};
use config::{Config, Settings, Tier};
use quota::{GateDecision, QuotaGate};
use routing::{prompt_stats, select_tier};
use transport::{HostTransport, Origin, Transport};

/// Plugin instance name assumed for metadata lookups (`<name>.gated`).
const PLUGIN_NAME: &str = "subscription-router";
const AUTO_MODEL: &str = "auto";

const TASK_KIND_HEADER: HeaderName = HeaderName::from_static("x-task-kind");
const CALLER_HEADER: HeaderName = HeaderName::from_static("x-caller");
/// Set on the upstream request and on the response of an auto-routed request.
const TIER_HEADER: HeaderName = HeaderName::from_static("x-subscription-router-tier");
/// Marks a 503 that this plugin produced.
const GATED_HEADER: HeaderName = HeaderName::from_static("x-subscription-router-gated");

pub struct SubscriptionRouter {
    settings: Settings,
    quota: QuotaGate,
    alerts: AlertManager,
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
        let body = serde_json::json!({
            "error": {
                "message": decision.message,
                "type": "insufficient_quota",
                "param": null,
                "code": "subscription_quota_exceeded",
            }
        });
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
        match probe_model(&data) {
            ModelProbe::Model { value, span } if value.trim().eq_ignore_ascii_case(AUTO_MODEL) => {
                let task_kind = header_text(&request, &TASK_KIND_HEADER);
                let caller = header_text(&request, &CALLER_HEADER);
                let (selected, source) = select_tier(
                    &self.settings,
                    task_kind.as_deref(),
                    caller.as_deref(),
                    || {
                        serde_json::from_slice::<Value>(&data)
                            .map(|json| prompt_stats(&json))
                            .unwrap_or_default()
                    },
                );
                let target = self.settings.tier_models.get(selected);
                if let Some(body) = splice_model(&data, span, target) {
                    rewritten = Some(body);
                    tier = Some(selected);
                    model = Some(target.to_owned());
                    state.tier = Some(selected);
                    note(&request, "tier", selected.as_str());
                    note(&request, "tierSource", source.as_str());
                    log!(
                        LogLevel::Debug,
                        "subscription-router: auto -> {target} (tier {}, by {})",
                        selected.as_str(),
                        source.as_str()
                    );
                }
            }
            ModelProbe::Model { value, .. } => {
                tier = self.settings.tier_models.tier_for_model(&value);
                model = Some(value);
            }
            ModelProbe::NoModel | ModelProbe::NotJson => {}
        }

        if let Some(model) = model.as_deref() {
            note(&request, "model", model);
            if !self.quota.is_noop()
                && let Some(decision) = self
                    .quota
                    .check(
                        model,
                        tier,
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
