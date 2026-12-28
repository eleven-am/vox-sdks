//! Integration tests: the SDK against an in-process fake Vox.

mod auth;
mod configure;
mod conversation;
mod fake;
mod gateway;
mod hook;
mod hook_end;
mod hook_state;
mod limits;
mod mapping;
mod requests;
mod rtc;

use eleven_vox::{Client, TokenSource};
use fake::Running;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

pub fn counting_client(vox: &Running) -> Client {
    let counter = Arc::new(AtomicUsize::new(0));
    let tokens = TokenSource::new(move || {
        let number = counter.fetch_add(1, Ordering::SeqCst) + 1;
        async move { Ok::<_, std::convert::Infallible>(format!("tok-{number}")) }
    });
    Client::new(&vox.endpoint, tokens).unwrap()
}

pub fn open_client(vox: &Running) -> Client {
    Client::loopback(&vox.endpoint).unwrap()
}
