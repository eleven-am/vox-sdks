//! The connection to Vox and the per-RPC authorization every service shares.

use crate::auth::TokenSource;
use crate::error::{Error, Result};
use std::net::IpAddr;
use std::time::Duration;
use tonic::Request;
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};

const LOOPBACK_NAME: &str = "localhost";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Handle to a Vox server; cheap to clone and safe to share across tasks.
///
/// Every RPC and stream open first asks the [`TokenSource`] for a fresh token and sends it as
/// `authorization: Bearer <token>`. The SDK reads no environment variables. The connection is
/// established lazily, so construction never touches the network.
#[derive(Clone, Debug)]
pub struct Client {
    channel: Channel,
    tokens: Option<TokenSource>,
}

impl Client {
    /// Builds a client for `endpoint`, such as `https://vox.horus.maix.ovh`.
    ///
    /// `https` endpoints use TLS with the system root certificates; `http` endpoints are
    /// plaintext. Fails with [`Error::InvalidArgument`] when the endpoint is not a valid `http` or
    /// `https` URL.
    pub fn new(endpoint: &str, tokens: TokenSource) -> Result<Self> {
        Self::connect_lazily(endpoint, Some(tokens))
    }

    /// Builds a client for an open Vox on this machine, such as `http://127.0.0.1:9090`.
    ///
    /// No `authorization` metadata is ever sent and no token is invented. Fails with
    /// [`Error::InvalidArgument`] when the endpoint is invalid or its host is not a loopback address.
    pub fn loopback(endpoint: &str) -> Result<Self> {
        let host = host_of(endpoint)?;
        if !is_loopback(&host) {
            return Err(Error::InvalidArgument(format!(
                "endpoint host {host:?} is not loopback; supply a token source with Client::new"
            )));
        }
        Self::connect_lazily(endpoint, None)
    }

    pub(crate) fn channel(&self) -> Channel {
        self.channel.clone()
    }

    pub(crate) async fn request<Message>(&self, message: Message) -> Result<Request<Message>> {
        let mut request = Request::new(message);
        if let Some(tokens) = &self.tokens {
            request
                .metadata_mut()
                .insert("authorization", tokens.bearer().await?);
        }
        Ok(request)
    }

    fn connect_lazily(endpoint: &str, tokens: Option<TokenSource>) -> Result<Self> {
        let target = Endpoint::from_shared(endpoint.to_owned()).map_err(|cause| {
            Error::InvalidArgument(format!("invalid endpoint {endpoint:?}: {cause}"))
        })?;
        let target = match target.uri().scheme_str() {
            Some("https") => target
                .tls_config(ClientTlsConfig::new().with_native_roots())
                .map_err(|cause| {
                    Error::InvalidArgument(format!(
                        "the system root certificates cannot be loaded: {cause}"
                    ))
                })?,
            Some("http") => target,
            _ => {
                return Err(Error::InvalidArgument(format!(
                    "endpoint {endpoint:?} must start with http:// or https://"
                )));
            }
        };
        Ok(Self {
            channel: target.connect_timeout(CONNECT_TIMEOUT).connect_lazy(),
            tokens,
        })
    }
}

fn host_of(endpoint: &str) -> Result<String> {
    let uri: tonic::codegen::http::Uri = endpoint
        .parse()
        .map_err(|_| Error::InvalidArgument(format!("invalid endpoint {endpoint:?}")))?;
    uri.host()
        .map(|host| host.trim_matches(['[', ']']).to_owned())
        .ok_or_else(|| Error::InvalidArgument(format!("endpoint {endpoint:?} has no host")))
}

fn is_loopback(host: &str) -> bool {
    host == LOOPBACK_NAME
        || host
            .parse::<IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn loopback_rejects_hosts_that_are_not_loopback() {
        for endpoint in [
            "http://vox.example.com:9090",
            "https://10.0.0.5",
            "http://192.168.1.2:1",
        ] {
            assert!(
                Client::loopback(endpoint).is_err(),
                "endpoint {endpoint}: got accepted, want rejected"
            );
        }
    }

    #[tokio::test]
    async fn loopback_accepts_loopback_hosts() {
        for endpoint in [
            "http://127.0.0.1:9090",
            "http://localhost:9090",
            "http://[::1]:9090",
        ] {
            assert!(
                Client::loopback(endpoint).is_ok(),
                "endpoint {endpoint}: got rejected, want accepted"
            );
        }
    }

    #[tokio::test]
    async fn rejects_endpoints_without_an_http_scheme() {
        for endpoint in ["vox.example.com", "ftp://vox.example.com", ""] {
            assert!(
                Client::loopback(endpoint).is_err(),
                "endpoint {endpoint:?}: got accepted, want rejected"
            );
        }
    }
}
