//! Live check of the SDK against the real Vox.
//!
//! Reads `VOX_LIVE_CLIENT_ID` and `VOX_LIVE_CLIENT_SECRET`, fetches a client-credentials token
//! from ISIS, then runs every step in order and prints one PASS or FAIL line per step. Set
//! `VOX_LIVE_ADMIN=1` to also create and delete a cloned voice. Tokens are never printed. The
//! process exits non-zero when any step fails.

mod pcm;
mod steps;
mod token;
mod wav;

use eleven_vox::{Client, TokenSource};
use std::process::ExitCode;

const VOX_ENDPOINT: &str = "https://vox.horus.maix.ovh";

#[tokio::main]
async fn main() -> ExitCode {
    let credentials = match token::Credentials::from_environment() {
        Ok(credentials) => credentials,
        Err(reason) => {
            println!("FAIL credentials: {reason}");
            return ExitCode::FAILURE;
        }
    };
    let issuer = token::Issuer::new(credentials);
    let source = TokenSource::new(move || {
        let issuer = issuer.clone();
        async move { issuer.token().await }
    });
    let client = match Client::new(VOX_ENDPOINT, source) {
        Ok(client) => client,
        Err(error) => {
            println!("FAIL connect: {error}");
            return ExitCode::FAILURE;
        }
    };
    if steps::run_all(&client).await == 0 {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
