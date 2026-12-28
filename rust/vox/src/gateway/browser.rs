//! The sending half of a browser WebSocket.

use super::wire;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::SinkExt;
use futures_util::stream::SplitSink;
use serde_json::{Value, json};

pub(super) const CLOSE_NORMAL: u16 = 1000;
pub(super) const CLOSE_GOING_AWAY: u16 = 1001;
pub(super) const CLOSE_INTERNAL_ERROR: u16 = 1011;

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
            reason: reason.to_owned().into(),
        };
        drop(self.sender.send(Message::Close(Some(frame))).await);
    }

    pub(super) async fn refuse(&mut self, message: &str) {
        let data = json!({"message": message});
        drop(self.send(None, wire::KIND_ERROR, data).await);
        self.close(CLOSE_INTERNAL_ERROR, "RTC gateway setup failed")
            .await;
    }
}
