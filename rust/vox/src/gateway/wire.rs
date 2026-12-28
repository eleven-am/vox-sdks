//! Translation of Vox events into the JSON frames `@eleven-am/vox-rtc-client` reads.

use crate::conversation::{Event, RequestedFlags};
use crate::rtc_event::{IceCandidate, RtcEvent, SignalingError};
use serde_json::{Map, Value, json};

pub(super) const KIND_READY: &str = "gateway.ready";
pub(super) const KIND_ERROR: &str = "gateway.error";
const KIND_ANSWER: &str = "rtc.answer";
const KIND_SIGNALING_ERROR: &str = "rtc.signaling_error";
const KIND_SESSION_CLOSED: &str = "rtc.session.closed";
const KIND_ICE_CANDIDATE: &str = "rtc.ice_candidate";
const KIND_WIRE_AUDIO_DELTA: &str = "response.audio.delta";

pub(super) struct Frame {
    pub(super) kind: String,
    pub(super) data: Value,
}

pub(super) enum Translation {
    Forward(Frame),
    Skip,
    Malformed(String),
}

const OUTPUT_AUDIO_FORMAT: &str = "pcm16";
const SESSION_SCOPE_KEY: &str = "session_id";
const NULLABLE_KEYS: [&str; 2] = ["candidate", "payload"];

pub(super) fn translate(
    event: &RtcEvent,
    session_id: &str,
    requested: RequestedFlags,
) -> Translation {
    match unscoped(event, requested) {
        Translation::Forward(mut frame) => {
            scope(&mut frame.data, session_id);
            Translation::Forward(frame)
        }
        other => other,
    }
}

fn scope(data: &mut Value, session_id: &str) {
    if let Value::Object(fields) = data {
        fields.insert(SESSION_SCOPE_KEY.to_owned(), json!(session_id));
        fields.retain(|key, value| !value.is_null() || NULLABLE_KEYS.contains(&key.as_str()));
    }
}

fn unscoped(event: &RtcEvent, requested: RequestedFlags) -> Translation {
    match event {
        RtcEvent::Conversation(conversation) => conversation_frame(conversation, requested),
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
        RtcEvent::Wire { kind, .. } if kind == KIND_WIRE_AUDIO_DELTA => Translation::Skip,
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

fn conversation_frame(event: &Event, requested: RequestedFlags) -> Translation {
    if matches!(event, Event::AudioDelta(_)) {
        return Translation::Skip;
    }
    match serde_json::to_value(event) {
        Ok(Value::Object(mut envelope)) => {
            let kind = envelope
                .remove("type")
                .and_then(|kind| kind.as_str().map(ToOwned::to_owned));
            let data = envelope.remove("data").unwrap_or(Value::Null);
            match kind {
                Some(kind) if matches!(event, Event::SessionCreated(_)) => {
                    frame(&kind, json!({"session": session_object(data, requested)}))
                }
                Some(kind) if matches!(event, Event::TranscriptDone(_)) => {
                    frame(&kind, without_empty_words(data))
                }
                Some(kind) if matches!(event, Event::ResponseCreated(_)) => {
                    frame(&kind, with_browser_output(data))
                }
                Some(kind) => frame(&kind, data),
                None => Translation::Malformed("conversation event has no type".to_owned()),
            }
        }
        _ => Translation::Malformed("conversation event is not an object".to_owned()),
    }
}

fn with_browser_output(mut data: Value) -> Value {
    if let Some(Value::Object(output)) = data.get_mut("output") {
        if output.get("voice").is_some_and(Value::is_null) {
            output.remove("voice");
        }
        if output.get("params").is_some_and(Value::is_null) {
            output.insert("params".to_owned(), json!({}));
        }
    }
    data
}

fn without_empty_words(mut data: Value) -> Value {
    if let Value::Object(fields) = &mut data
        && fields.get("words").is_some_and(|words| words == &json!([]))
    {
        fields.remove("words");
    }
    data
}

fn session_object(mut session: Value, requested: RequestedFlags) -> Value {
    if let Value::Object(fields) = &mut session {
        let policy = fields.remove("policy").unwrap_or(Value::Null);
        fields.insert("turn_policy".to_owned(), browser_policy(&policy));
        let rate = fields.get("sample_rate").cloned().unwrap_or(Value::Null);
        fields.insert("output_sample_rate".to_owned(), rate);
        fields.insert("output_audio_format".to_owned(), json!(OUTPUT_AUDIO_FORMAT));
        fields.insert(
            "include_word_timestamps".to_owned(),
            json!(requested.include_word_timestamps),
        );
        fields.insert("speech_context".to_owned(), json!(requested.speech_context));
    }
    session
}

fn browser_policy(policy: &Value) -> Value {
    if policy.is_null() {
        return Value::Null;
    }
    json!({
        "allow_interrupt_while_speaking": policy["allow_interrupt_while_speaking"],
        "partial_interrupts": policy["partial_interrupts"],
    })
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

    const SESSION: &str = "sess-1";

    fn forwarded(event: &RtcEvent) -> Frame {
        match translate(event, SESSION, RequestedFlags::default()) {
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
            json!({"state": "speaking", "previous_state": "dreaming", "session_id": "sess-1"}),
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
            json!({"message": "busy", "code": "response_already_active", "recoverable": true, "generation_id": "g1", "session_id": "sess-1"}),
            "input {event:?}"
        );
    }

    #[test]
    fn audio_and_browser_events_are_not_forwarded() {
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
        for event in [audio, browser] {
            assert!(
                matches!(
                    translate(&event, SESSION, RequestedFlags::default()),
                    Translation::Skip
                ),
                "input {event:?}: got a frame, want skip"
            );
        }
    }

    #[test]
    fn previews_and_eou_predictions_are_forwarded_with_the_session_id() {
        let revoked = RtcEvent::Conversation(Event::TurnPreviewRevoked { preview_id: 7 });
        let frame = forwarded(&revoked);
        assert_eq!(
            (frame.kind.as_str(), frame.data),
            (
                "turn.preview.revoked",
                json!({"preview_id": 7, "session_id": "sess-1"})
            ),
            "input {revoked:?}"
        );
    }

    #[test]
    fn wire_events_must_carry_json_objects() {
        let good = RtcEvent::Wire {
            kind: "rtc.connection_state".to_owned(),
            payload_json: r#"{"state":"connected"}"#.to_owned(),
        };
        assert_eq!(
            forwarded(&good).data,
            json!({"state": "connected", "session_id": "sess-1"})
        );
        let bad = RtcEvent::Wire {
            kind: "rtc.connection_state".to_owned(),
            payload_json: "[1]".to_owned(),
        };
        assert!(
            matches!(
                translate(&bad, SESSION, RequestedFlags::default()),
                Translation::Malformed(_)
            ),
            "input {bad:?}: want Malformed"
        );
    }

    #[test]
    fn session_created_keeps_its_nested_session_object_and_the_session_id() {
        let event = RtcEvent::Conversation(Event::SessionCreated(crate::SessionCreated {
            turn_profile: "balanced".to_owned(),
            policy: Some(crate::TurnPolicy {
                allow_interrupt_while_speaking: Some(true),
                partial_interrupts: Some(false),
                min_interrupt_words: Some(3),
                ..Default::default()
            }),
            turn_previews: false,
            turn_detector: "smart".to_owned(),
            stt_model: "parakeet".to_owned(),
            tts_model: "kokoro".to_owned(),
            voice: "af_heart".to_owned(),
            language: "en".to_owned(),
            sample_rate: 24_000,
            vad_backend: "silero".to_owned(),
        }));
        let frame = forwarded(&event);
        assert_eq!(frame.kind, "session.created", "input {event:?}");
        assert_eq!(
            frame.data,
            json!({
                "session": {
                    "turn_profile": "balanced",
                    "turn_policy": {"allow_interrupt_while_speaking": true, "partial_interrupts": false},
                    "turn_previews": false,
                    "turn_detector": "smart",
                    "stt_model": "parakeet",
                    "tts_model": "kokoro",
                    "voice": "af_heart",
                    "language": "en",
                    "sample_rate": 24000,
                    "vad_backend": "silero",
                    "output_sample_rate": 24000,
                    "output_audio_format": "pcm16",
                    "include_word_timestamps": false,
                    "speech_context": false
                },
                "session_id": "sess-1"
            }),
            "input {event:?}"
        );
    }

    #[test]
    fn signaling_frames_are_scoped_and_keep_a_null_candidate() {
        let event = RtcEvent::CandidatesComplete {
            generation: Some(2),
        };
        assert_eq!(
            forwarded(&event).data,
            json!({"candidate": null, "generation": 2, "session_id": "sess-1"}),
            "input {event:?}"
        );
        let answer = RtcEvent::Answer {
            sdp: "s".to_owned(),
            generation: None,
        };
        assert_eq!(
            forwarded(&answer).data,
            json!({"answer": {"type": "answer", "sdp": "s"}, "session_id": "sess-1"}),
            "input {answer:?}: a null generation is left out"
        );
    }

    #[test]
    fn a_wire_audio_delta_is_never_forwarded() {
        let event = RtcEvent::Wire {
            kind: "response.audio.delta".to_owned(),
            payload_json: r#"{"audio":"AAAA"}"#.to_owned(),
        };
        assert!(
            matches!(
                translate(&event, SESSION, RequestedFlags::default()),
                Translation::Skip
            ),
            "input {event:?}: got a frame, want skip"
        );
    }

    #[test]
    fn empty_word_lists_are_left_out_of_transcripts() {
        let event = RtcEvent::Conversation(Event::TranscriptDone(crate::TranscriptDone {
            transcript: "hi".to_owned(),
            language: "en".to_owned(),
            start_ms: 0,
            end_ms: 10,
            eou_probability: None,
            words: Vec::new(),
            speech_context: None,
            preview_id: None,
        }));
        let frame = forwarded(&event);
        assert!(
            frame.data.get("words").is_none(),
            "input: a transcript without words; got {}, want no words key",
            frame.data
        );
    }
}
