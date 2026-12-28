//! Axum relay between a browser using `@eleven-am/vox-rtc-client` and a Vox WebRTC session.

mod browser;
mod protocol;
mod relay;
mod setup;
mod wire;

use crate::client::Client;
use crate::error::{BoxError, Error};
use crate::rtc::RtcCall;
use crate::rtc_event::RtcEvent;
use axum::Router;
use axum::extract::{State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures_util::future::BoxFuture;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::{Notify, mpsc, watch};

const DEFAULT_PATH: &str = "/api/vox/rtc";

/// What the application receives for each browser that connected and was attached to Vox.
///
/// The gateway forwards signaling and conversation events to the browser itself. The application
/// uses this to configure the session, drive responses and read the events, typically from a
/// spawned task, because the hook must return before the browser is told the session is ready.
pub struct GatewaySession {
    /// Headers of the browser's WebSocket upgrade request, for authenticating the browser.
    pub headers: HeaderMap,
    /// The control stream of the session; the gateway keeps its own handle to relay signaling.
    pub call: Arc<RtcCall>,
    /// A copy of every event Vox sends; it ends when the session ends.
    pub events: mpsc::UnboundedReceiver<RtcEvent>,
}

/// Application callback run once per browser session before the browser is told it is ready.
///
/// Returning an error refuses the browser: it receives `gateway.error` and the session is closed.
pub type SessionHook =
    Arc<dyn Fn(GatewaySession) -> BoxFuture<'static, Result<(), BoxError>> + Send + Sync>;

/// Callback receiving errors the gateway cannot report to a caller.
pub type ErrorHook = Arc<dyn Fn(&Error) + Send + Sync>;

/// Settings of a [`Gateway`].
#[derive(Clone)]
pub struct GatewayOptions {
    /// WebSocket path the router serves; `/api/vox/rtc` by default.
    pub path: String,
    /// Whether Vox forwards conversation events to the browser's data channel; Vox's default when absent.
    pub browser_events: Option<bool>,
    /// Runs for each browser session; see [`GatewaySession`].
    pub on_session: Option<SessionHook>,
    /// Receives errors the gateway cannot report to a caller, such as a failed session creation.
    pub on_error: Option<ErrorHook>,
}

impl Default for GatewayOptions {
    fn default() -> Self {
        Self {
            path: DEFAULT_PATH.to_owned(),
            browser_events: None,
            on_session: None,
            on_error: None,
        }
    }
}

pub(crate) struct GatewayState {
    client: Client,
    options: GatewayOptions,
    shutdown: watch::Sender<Option<String>>,
    active: AtomicUsize,
    drained: Notify,
}

impl GatewayState {
    fn report(&self, error: &Error) {
        if let Some(hook) = &self.options.on_error {
            hook(error);
        }
    }

    fn is_shutting_down(&self) -> bool {
        self.shutdown.borrow().is_some()
    }
}

/// Browser relay: speaks the `@eleven-am/vox-rtc-client` gateway protocol over a WebSocket,
/// creates a Vox WebRTC session per browser, attaches to it over gRPC and relays SDP, ICE and
/// events. It never exposes the application's access token to the browser.
#[derive(Clone)]
pub struct Gateway {
    state: Arc<GatewayState>,
}

impl Gateway {
    /// Builds a gateway that opens sessions with `client`.
    pub fn new(client: Client, options: GatewayOptions) -> Self {
        let (shutdown, _) = watch::channel(None);
        Self {
            state: Arc::new(GatewayState {
                client,
                options,
                shutdown,
                active: AtomicUsize::new(0),
                drained: Notify::new(),
            }),
        }
    }

    /// An axum router serving the browser WebSocket at the configured path.
    ///
    /// The application authenticates browsers itself, from the headers in [`GatewaySession`] or
    /// with middleware around this router.
    pub fn router(&self) -> Router {
        Router::new()
            .route(&normalize_path(&self.state.options.path), get(upgrade))
            .with_state(self.state.clone())
    }

    /// Stops accepting browsers, closes every open session with `reason` and waits until all have ended.
    ///
    /// Browsers connecting afterwards are refused with 503. Calling it again waits for the same drain.
    pub async fn close(&self, reason: &str) {
        self.state.shutdown.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(reason.to_owned());
            true
        });
        loop {
            let notified = self.state.drained.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.state.active.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }
}

async fn upgrade(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    socket: WebSocketUpgrade,
) -> Response {
    if state.is_shutting_down() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "RTC gateway is shutting down",
        )
            .into_response();
    }
    socket.on_upgrade(move |socket| relay::serve(socket, headers, state))
}

fn normalize_path(path: &str) -> String {
    format!("/{}", path.trim().trim_matches('/'))
}

#[cfg(test)]
mod tests {
    use super::normalize_path;

    #[test]
    fn paths_are_normalized_to_one_leading_slash() {
        for (input, want) in [
            ("api/vox/rtc", "/api/vox/rtc"),
            ("/a/", "/a"),
            ("  ", "/"),
            ("/", "/"),
        ] {
            assert_eq!(normalize_path(input), want, "input {input:?}");
        }
    }
}
