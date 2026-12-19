//! Body buffering, exact restoration, and the surgical `"model"` rewrite.

use std::ops::Range;
use std::pin::Pin;
use std::task::{Context, Poll};

use agentgateway_sdk::body::BoxBody;
use agentgateway_sdk::{Error, Result};
use bytes::Bytes;
use http::HeaderMap;
use http_body::{Body, Frame};
use serde::Deserialize;
use serde_json::value::RawValue;

/// What was read from a body before it ended or passed the limit.
#[derive(Debug, Default)]
pub(crate) struct Buffered {
    pub data: Vec<u8>,
    pub trailers: Option<HeaderMap>,
    /// Uninspected tail of a frame crossing the limit, kept without copying.
    pub overflow: Bytes,
    pub complete: bool,
}

/// Reads `body` until it ends or a frame crosses `limit`.
///
/// Unlike the SDK's `collect`, going over the limit is not an error and loses
/// nothing: the caller chains the buffered bytes with the remaining stream.
pub(crate) async fn read_up_to<B>(body: &mut B, limit: usize) -> Result<Buffered>
where
    B: Body<Data = Bytes, Error = Error> + Unpin,
{
    let mut out = Buffered::default();
    loop {
        let frame = std::future::poll_fn(|cx| Pin::new(&mut *body).poll_frame(cx)).await;
        let Some(frame) = frame else {
            out.complete = true;
            return Ok(out);
        };
        match frame?.into_data() {
            Ok(mut chunk) => {
                let remaining = limit.saturating_sub(out.data.len());
                if chunk.len() > remaining {
                    out.data.extend_from_slice(&chunk.split_to(remaining));
                    out.overflow = chunk;
                    return Ok(out);
                }
                out.data.extend_from_slice(&chunk);
            }
            Err(frame) => {
                if let Ok(trailers) = frame.into_trailers() {
                    let merged = out.trailers.get_or_insert_with(HeaderMap::new);
                    for (name, value) in &trailers {
                        merged
                            .try_append(name.clone(), value.clone())
                            .map_err(|_| Error::msg("too many body trailers"))?;
                    }
                }
            }
        }
    }
}

/// Replays buffered bytes, then the unread remainder of the original stream,
/// then any trailers that were buffered.
pub(crate) struct ReplayBody {
    prefix: Option<Bytes>,
    overflow: Option<Bytes>,
    rest: Option<BoxBody>,
    trailers: Option<HeaderMap>,
}

impl ReplayBody {
    /// A fully buffered body.
    pub(crate) fn complete(data: Bytes, trailers: Option<HeaderMap>) -> Self {
        Self {
            prefix: Some(data),
            overflow: None,
            rest: None,
            trailers,
        }
    }

    /// Buffered bytes followed by the stream they were read from.
    pub(crate) fn partial<B>(prefix: Bytes, overflow: Bytes, rest: B) -> Self
    where
        B: Body<Data = Bytes, Error = Error> + Send + 'static,
    {
        Self {
            prefix: Some(prefix),
            overflow: Some(overflow),
            rest: Some(Box::pin(rest)),
            trailers: None,
        }
    }
}

impl Body for ReplayBody {
    type Data = Bytes;
    type Error = Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<std::result::Result<Frame<Bytes>, Error>>> {
        let this = self.get_mut();
        if let Some(prefix) = this.prefix.take()
            && !prefix.is_empty()
        {
            return Poll::Ready(Some(Ok(Frame::data(prefix))));
        }
        if let Some(chunk) = this.overflow.take() {
            return Poll::Ready(Some(Ok(Frame::data(chunk))));
        }
        if let Some(rest) = this.rest.as_mut() {
            match rest.as_mut().poll_frame(cx) {
                Poll::Ready(None) => this.rest = None,
                other => return other,
            }
        }
        Poll::Ready(
            this.trailers
                .take()
                .map(|trailers| Ok(Frame::trailers(trailers))),
        )
    }
}

/// Result of looking for a top-level `"model"` string in a request body.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ModelProbe {
    /// Not a JSON object.
    NotJson,
    /// A JSON object without a string `"model"`.
    NoModel,
    /// The decoded model name and the byte range of its JSON string literal.
    Model { value: String, span: Range<usize> },
}

#[derive(Deserialize)]
struct Probe<'a> {
    #[serde(borrow, default)]
    model: Option<&'a RawValue>,
}

/// Finds the top-level `"model"` without re-serializing the document.
pub(crate) fn probe_model(data: &[u8]) -> ModelProbe {
    // Derived struct deserializers also accept arrays; only objects qualify.
    let first = data.iter().find(|byte| !byte.is_ascii_whitespace());
    if first != Some(&b'{') {
        return ModelProbe::NotJson;
    }
    let Ok(probe) = serde_json::from_slice::<Probe<'_>>(data) else {
        return ModelProbe::NotJson;
    };
    let Some(raw) = probe.model.map(RawValue::get) else {
        return ModelProbe::NoModel;
    };
    let Ok(value) = serde_json::from_str::<String>(raw) else {
        return ModelProbe::NoModel;
    };
    // A borrowed RawValue is a subslice of `data`; recover its offset and check it.
    let start = (raw.as_ptr() as usize).checked_sub(data.as_ptr() as usize);
    let span = start.and_then(|start| Some(start..start.checked_add(raw.len())?));
    match span {
        Some(span) if data.get(span.clone()) == Some(raw.as_bytes()) => {
            ModelProbe::Model { value, span }
        }
        _ => ModelProbe::NoModel,
    }
}

/// Replaces the bytes at `span` with `model` as a JSON string, leaving every
/// other byte of `data` as it was.
pub(crate) fn splice_model(data: &[u8], span: Range<usize>, model: &str) -> Option<Vec<u8>> {
    let head = data.get(..span.start)?;
    let tail = data.get(span.end..)?;
    let literal = serde_json::to_vec(model).ok()?;
    let mut out = Vec::with_capacity(head.len() + literal.len() + tail.len());
    out.extend_from_slice(head);
    out.extend_from_slice(&literal);
    out.extend_from_slice(tail);
    Some(out)
}
