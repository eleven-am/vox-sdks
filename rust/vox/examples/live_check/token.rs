//! Client-credentials tokens from ISIS for the live check.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TOKEN_URL: &str = "https://isis.maix.ovh/oauth2/token";
const RESOURCE: &str = "https://vox.horus.maix.ovh";
const DEFAULT_LIFETIME_SECONDS: u64 = 60;
const EXPIRY_MARGIN: Duration = Duration::from_secs(30);

pub struct Credentials {
    client_id: String,
    client_secret: String,
}

impl Credentials {
    pub fn from_environment() -> Result<Self, String> {
        let read = |name: &str| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("{name} is not set"))
        };
        Ok(Self {
            client_id: read("VOX_LIVE_CLIENT_ID")?,
            client_secret: read("VOX_LIVE_CLIENT_SECRET")?,
        })
    }
}

struct Cached {
    value: String,
    good_until: Instant,
}

#[derive(Clone)]
pub struct Issuer {
    credentials: Arc<Credentials>,
    http: reqwest::Client,
    cached: Arc<Mutex<Option<Cached>>>,
}

#[derive(serde::Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: Option<u64>,
}

impl Issuer {
    pub fn new(credentials: Credentials) -> Self {
        Self {
            credentials: Arc::new(credentials),
            http: reqwest::Client::new(),
            cached: Arc::default(),
        }
    }

    pub async fn token(&self) -> Result<String, std::io::Error> {
        if let Some(value) = self.fresh() {
            return Ok(value);
        }
        let issued = self.request().await.map_err(std::io::Error::other)?;
        let lifetime = Duration::from_secs(issued.expires_in.unwrap_or(DEFAULT_LIFETIME_SECONDS));
        *self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Cached {
            value: issued.access_token.clone(),
            good_until: Instant::now() + lifetime.saturating_sub(EXPIRY_MARGIN),
        });
        Ok(issued.access_token)
    }

    fn fresh(&self) -> Option<String> {
        let cached = self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cached
            .as_ref()
            .filter(|token| token.good_until > Instant::now())
            .map(|token| token.value.clone())
    }

    async fn request(&self) -> Result<TokenResponse, String> {
        let response = self
            .http
            .post(TOKEN_URL)
            .basic_auth(
                form_encode(&self.credentials.client_id),
                Some(form_encode(&self.credentials.client_secret)),
            )
            .form(&[("grant_type", "client_credentials"), ("resource", RESOURCE)])
            .send()
            .await
            .map_err(|error| format!("token request failed: {}", error.without_url()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!("token endpoint answered {status}"));
        }
        response
            .json()
            .await
            .map_err(|error| format!("token response unreadable: {}", error.without_url()))
    }
}

fn form_encode(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'-' | b'.' | b'_' | b'*' => {
                encoded.push(char::from(byte));
            }
            b' ' => encoded.push('+'),
            other => encoded.push_str(&format!("%{other:02X}")),
        }
    }
    encoded
}
