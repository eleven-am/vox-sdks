//! The sending half of a browser WebSocket.

use super::wire;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::SinkExt;
use futures_util::stream::SplitSink;
use serde_json::{Value, json};

pub(super) const CLOSE_NORMAL: u16 = 1000;
pub(super) const CLOSE_GOING_AWAY: u16 = 1001;
pub(super) const CLOSE_INTERNAL_ERROR: u16 = 1011;

const MAX_CLOSE_REASON_BYTES: usize = 123;

pub(super) struct Browser {
    sender: SplitSink<WebSocket, Message>,
}

impl Browser {
    pub(super) fn new(sender: SplitSink<WebSocket, Message>) -> Self {
        Self { sender }
    }

    pub(super) async fn send(
        &mut self,
        id: Option<&str>,
        kind: &str,
        data: Value,
    ) -> Result<(), axum::Error> {
        let mut frame = json!({"type": kind, "data": data});
        if let Some(id) = id {
            frame["id"] = Value::String(id.to_owned());
        }
        self.sender
            .send(Message::Text(frame.to_string().into()))
            .await
    }

    pub(super) async fn close(&mut self, code: u16, reason: &str) {
        let frame = CloseFrame {
            code,
            reason: shortened(reason).to_owned().into(),
        };
        drop(self.sender.send(Message::Close(Some(frame))).await);
    }

    pub(super) async fn refuse(&mut self, reason: &str) {
        let data = json!({"message": reason});
        drop(self.send(None, wire::KIND_ERROR, data).await);
        self.close(CLOSE_INTERNAL_ERROR, reason).await;
    }
}

fn shortened(reason: &str) -> &str {
    let mut end = reason.len().min(MAX_CLOSE_REASON_BYTES);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    &reason[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_reasons_are_cut_at_a_character_boundary_within_the_frame_limit() {
        let long = "é".repeat(100);
        let cut = shortened(&long);
        assert!(
            cut.len() <= MAX_CLOSE_REASON_BYTES && long.starts_with(cut) && cut.len() == 122,
            "input: 100 two-byte characters; got {} bytes, want 122",
            cut.len()
        );
        assert_eq!(shortened("short"), "short");
    }
}
