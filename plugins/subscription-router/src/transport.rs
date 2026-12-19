//! Outbound HTTP for the status poll and the alert webhook.
//!
//! Production calls go through the host with the SDK's `http_call`. The trait
//! exists so tests can stand in for the host, whose mock has no callouts.

use std::time::Duration;

use agentgateway_sdk::{HttpRequest, RequestContext, ResponseContext, Result, async_trait};
use http::{HeaderMap, Method, Uri};

use crate::timeout::with_timeout;

/// The request or response a callout is made on behalf of.
#[derive(Clone, Copy)]
pub(crate) enum Origin<'a> {
    Request(&'a RequestContext),
    Response(&'a ResponseContext),
}

pub(crate) struct Outbound {
    pub method: Method,
    pub uri: Uri,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

pub(crate) struct Inbound {
    pub status: u16,
    pub body: Vec<u8>,
}

#[async_trait]
pub(crate) trait Transport: Send + Sync + 'static {
    /// Sends `call` and buffers at most `max_body` bytes. Zero requests status only.
    async fn send(&self, origin: Origin<'_>, call: Outbound, max_body: usize) -> Result<Inbound>;
}

/// Sends callouts through the gateway, bounded by the host's timer.
pub(crate) struct HostTransport {
    pub timeout: Duration,
}

#[async_trait]
impl Transport for HostTransport {
    async fn send(&self, origin: Origin<'_>, call: Outbound, max_body: usize) -> Result<Inbound> {
        let mut request = HttpRequest::new(call.method, call.uri);
        request.headers = call.headers;
        request.body = call.body.into();
        let pending = match origin {
            Origin::Request(request_ctx) => request_ctx.http_call(request)?,
            Origin::Response(response_ctx) => response_ctx.http_call(request)?,
        };
        with_timeout(
            async move {
                let response = pending.await?;
                let status = response.status;
                let body = if max_body == 0 || !(200..300).contains(&status) {
                    Vec::new()
                } else {
                    response.body.collect(max_body).await?
                };
                Ok(Inbound { status, body })
            },
            self.timeout,
        )
        .await
    }
}
