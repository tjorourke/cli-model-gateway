//! Bounds a host callout with the host's own timer.

use std::future::Future;
use std::task::Poll;
use std::time::Duration;

use agentgateway_sdk::{Error, Result, sleep};

/// Resolves to `future`'s output, or an error once `limit` has passed.
///
/// Fail the callout if the host cannot enforce the deadline.
pub(crate) async fn with_timeout<T, F>(future: F, limit: Duration) -> Result<T>
where
    F: Future<Output = Result<T>> + Send,
{
    let mut future = Box::pin(future);
    let mut timer = Box::pin(sleep(limit));
    std::future::poll_fn(move |cx| {
        if let Poll::Ready(output) = future.as_mut().poll(cx) {
            return Poll::Ready(output);
        }
        match timer.as_mut().poll(cx) {
            Poll::Ready(Ok(())) => Poll::Ready(Err(Error::msg(format!(
                "timed out after {} ms",
                limit.as_millis()
            )))),
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Pending => Poll::Pending,
        }
    })
    .await
}
