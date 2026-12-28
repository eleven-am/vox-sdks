//! Translation of Vox events into the JSON frames `@eleven-am/vox-rtc-client` reads.

use crate::conversation::Event;
use crate::rtc_event::{IceCandidate, RtcEvent, SignalingError};
use serde_json::{Map, Value, json};

pub(super) const KIND_READY: &str = "gateway.ready";
pub(super) const KIND_ERROR: &str = "gateway.error";
const KIND_ANSWER: &str = "rtc.answer";
const KIND_SIGNALING_ERROR: &str = "rtc.signaling_error";
const KIND_SESSION_CLOSED: &str = "rtc.session.closed";
const KIND_ICE_CANDIDATE: &str = "rtc.ice_candidate";

pub(super) struct Frame {
    pub(super) kind: String,
    pub(super) data: Value,
}

pub(super) enum Translation {
    Forward(Frame),
    Skip,
    Malformed(String),
}

pub(super) fn translate(event: &RtcEvent) -> Translation {
    match event {
        RtcEvent::Conversation(conversation) => conversation_frame(conversation),
        RtcEvent::Answer { sdp, generation } => frame(
            KIND_ANSWER,
            json!({"answer": {"type": "answer", "sdp": sdp}, "generation": generation}),
        ),
        RtcEvent::Candidate(candidate) => frame(KIND_ICE_CANDIDATE, candidate_data(candidate)),
        RtcEvent::CandidatesComplete { generation } => frame(
            KIND_ICE_CANDIDATE,
            json!({"candidate": null, "generation": generation}),
        ),
        RtcEvent::SignalingError(error) => frame(KIND_SIGNALING_ERROR, signaling_error_data(error)),
        RtcEvent::Closed { reason } => frame(KIND_SESSION_CLOSED, json!({"reason": reason})),
        RtcEvent::Wire { kind, payload_json } => wire_frame(kind, payload_json),
        RtcEvent::BrowserEvent { .. } => Translation::Skip,
    }
}

pub(super) fn ready_data(bootstrap: &crate::RtcBootstrap) -> Value {
    let servers: Vec<Value> = bootstrap.ice_servers.iter().map(ice_server_data).collect();
    json!({
        "session": {
            "sessionId": bootstrap.session_id,
            "expiresAt": bootstrap.expires_at,
            "attachTtlSeconds": bootstrap.attach_ttl_seconds,
            "iceServers": servers,
        }
    })
}

fn ice_server_data(server: &crate::IceServer) -> Value {
    let mut data = Map::new();
    data.insert("urls".to_owned(), json!(server.urls));
    if let Some(username) = &server.username {
        data.insert("username".to_owned(), json!(username));
    }
    if let Some(credential) = &server.credential {
        data.insert("credential".to_owned(), json!(credential));
    }
    Value::Object(data)
}

fn frame(kind: &str, data: Value) -> Translation {
    Translation::Forward(Frame {
        kind: kind.to_owned(),
        data,
    })
}

fn conversation_frame(event: &Event) -> Translation {
    if matches!(
        event,
        Event::AudioDelta(_)
            | Event::TurnPreview { .. }
            | Event::TurnPreviewRevoked { .. }
            | Event::TurnEouPredicted(_)
    ) {
        return Translation::Skip;
    }
    match serde_json::to_value(event) {
        Ok(Value::Object(mut envelope)) => {
            let kind = envelope
                .remove("type")
                .and_then(|kind| kind.as_str().map(ToOwned::to_owned));
            let data = without_nulls(envelope.remove("data").unwrap_or(Value::Null));
            match kind {
                Some(kind) if matches!(event, Event::SessionCreated(_)) => {
                    frame(&kind, json!({"session": data}))
                }
                Some(kind) => frame(&kind, data),
                None => Translation::Malformed("conversation event has no type".to_owned()),
            }
        }
        _ => Translation::Malformed("conversation event is not an object".to_owned()),
    }
}

fn without_nulls(value: Value) -> Value {
    match value {
        Value::Object(object) => Value::Object(
            object
                .into_iter()
                .filter(|(_, field)| !field.is_null())
                .map(|(key, field)| (key, without_nulls(field)))
                .collect(),
        ),
        other => other,
    }
}

fn candidate_data(candidate: &IceCandidate) -> Value {
    json!({
        "candidate": {
            "candidate": candidate.candidate,
            "sdpMid": candidate.sdp_mid,
            "sdpMLineIndex": candidate.sdp_m_line_index,
            "usernameFragment": candidate.username_fragment,
        },
        "generation": candidate.generation,
    })
}

fn signaling_error_data(error: &SignalingError) -> Value {
    json!({
        "message": error.message,
        "code": error.code.as_str(),
        "recoverable": error.recoverable,
        "generation_id": error.generation_id,
        "generation": error.generation,
    })
}

fn wire_frame(kind: &str, payload_json: &str) -> Translation {
    match serde_json::from_str::<Value>(payload_json) {
        Ok(data @ Value::Object(_)) => frame(kind, data),
        _ => Translation::Malformed(format!(
            "Vox sent {kind} with a payload that is not a JSON object"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversation::{ErrorCode, ErrorEvent, TurnState};

    fn forwarded(event: &RtcEvent) -> Frame {
        match translate(event) {
            Translation::Forward(frame) => frame,
            _ => panic!("input {event:?}: got no frame, want one"),
        }
    }

    #[test]
    fn state_changes_use_the_browser_wire_names() {
        let event = RtcEvent::Conversation(Event::StateChanged {
            state: TurnState::Speaking,
            previous_state: TurnState::Unknown("dreaming".to_owned()),
        });
        let frame = forwarded(&event);
        assert_eq!(frame.kind, "turn.state_changed");
        assert_eq!(
            frame.data,
            json!({"state": "speaking", "previous_state": "dreaming"}),
            "input {event:?}"
        );
    }

    #[test]
    fn error_events_keep_code_recoverable_and_generation() {
        let event = RtcEvent::Conversation(Event::Error(ErrorEvent {
            message: "busy".to_owned(),
            code: ErrorCode::ResponseAlreadyActive,
            recoverable: true,
            generation_id: Some("g1".to_owned()),
        }));
        let frame = forwarded(&event);
        assert_eq!(frame.kind, "error");
        assert_eq!(
            frame.data,
            json!({"message": "busy", "code": "response_already_active", "recoverable": true, "generation_id": "g1"}),
            "input {event:?}"
        );
    }

    #[test]
    fn audio_preview_and_browser_events_are_not_forwarded() {
        let audio = RtcEvent::Conversation(Event::AudioDelta(crate::AudioDelta {
            audio: vec![1],
            sample_rate: 24_000,
            response_id: "r".to_owned(),
            sequence: 0,
        }));
        let browser = RtcEvent::BrowserEvent {
            name: "x".to_owned(),
            json: "{}".to_owned(),
        };
        let preview = RtcEvent::Conversation(Event::TurnPreviewRevoked { preview_id: 1 });
        for event in [audio, browser, preview] {
            assert!(
                matches!(translate(&event), Translation::Skip),
                "input {event:?}: got a frame, want skip"
            );
        }
    }

    #[test]
    fn wire_events_must_carry_json_objects() {
        let good = RtcEvent::Wire {
            kind: "rtc.connection_state".to_owned(),
            payload_json: r#"{"state":"connected"}"#.to_owned(),
        };
        assert_eq!(forwarded(&good).data, json!({"state": "connected"}));
        let bad = RtcEvent::Wire {
            kind: "rtc.connection_state".to_owned(),
            payload_json: "[1]".to_owned(),
        };
        assert!(
            matches!(translate(&bad), Translation::Malformed(_)),
            "input {bad:?}: want Malformed"
        );
    }
}
