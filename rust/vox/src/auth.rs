//! Access-token sources and the `authorization` metadata built from them.

use crate::error::{BoxError, Error, Result, TokenFailure};
use futures_util::future::BoxFuture;
use std::future::Future;
use std::sync::Arc;
use tonic::metadata::{Ascii, MetadataValue};

const FIRST_VISIBLE_ASCII: u8 = 0x21;
const LAST_VISIBLE_ASCII: u8 = 0x7e;

/// Caller-supplied async function returning a raw ISIS access token.
///
/// The SDK calls it before every RPC and stream open and never caches the result;
/// caching and refresh belong to the caller. The SDK depends on no ISIS library.
#[derive(Clone)]
pub struct TokenSource {
    fetch: Arc<dyn Fn() -> BoxFuture<'static, std::result::Result<String, BoxError>> + Send + Sync>,
}

impl TokenSource {
    /// Wraps `source`, an async function returning a token or the error that prevented one.
    ///
    /// A failure surfaces from the RPC as [`Error::TokenUnavailable`] carrying that error.
    pub fn new<Source, Pending, Failure>(source: Source) -> Self
    where
        Source: Fn() -> Pending + Send + Sync + 'static,
        Pending: Future<Output = std::result::Result<String, Failure>> + Send + 'static,
        Failure: Into<BoxError> + 'static,
    {
        Self {
            fetch: Arc::new(move || {
                let pending = source();
                Box::pin(async move { pending.await.map_err(Into::into) })
            }),
        }
    }

    /// Fetches a fresh token and returns it as `Bearer` metadata.
    ///
    /// Fails with [`Error::TokenUnavailable`] when the source fails and with
    /// [`Error::InvalidToken`] when the token is empty or not visible ASCII.
    pub(crate) async fn bearer(&self) -> Result<MetadataValue<Ascii>> {
        let token = (self.fetch)()
            .await
            .map_err(|cause| Error::TokenUnavailable(TokenFailure::new(cause)))?;
        validate(&token)?;
        format!("Bearer {token}")
            .parse()
            .map_err(|_| Error::InvalidToken)
    }
}

fn validate(token: &str) -> Result<()> {
    let visible = token
        .bytes()
        .all(|byte| (FIRST_VISIBLE_ASCII..=LAST_VISIBLE_ASCII).contains(&byte));
    if token.is_empty() || !visible {
        return Err(Error::InvalidToken);
    }
    Ok(())
}

impl std::fmt::Debug for TokenSource {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("TokenSource")
    }
}

#[cfg(test)]
mod tests {
    use super::validate;

    #[test]
    fn rejects_tokens_that_are_not_visible_ascii() {
        for token in ["", " ", "a b", "tok\n", "tökén", "tab\t"] {
            assert!(
                validate(token).is_err(),
                "input {token:?}: got accepted, want rejected"
            );
        }
    }

    #[test]
    fn accepts_visible_ascii_tokens() {
        for token in ["a", "eyJhbGciOi.J9.sig-_~", "!~"] {
            assert!(
                validate(token).is_ok(),
                "input {token:?}: got rejected, want accepted"
            );
        }
    }
}
