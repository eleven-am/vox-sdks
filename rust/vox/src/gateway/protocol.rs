//! Parsing of the browser-to-gateway messages of `@eleven-am/vox-rtc-client`.

use crate::json::MAX_SAFE_INTEGER;
use crate::rtc_event::IceCandidate;
use serde_json::{Map, Value};

pub(super) const CODE_COMMAND_INVALID: &str = "command_invalid";
pub(super) const DEFAULT_CLOSE_REASON: &str = "client_closed";

pub(super) struct BrowserOffer {
    pub(super) sdp: String,
    pub(super) restart: bool,
    pub(super) generation: Option<u64>,
}

pub(super) enum BrowserCommand {
    Offer(BrowserOffer),
    Candidate {
        candidate: Option<IceCandidate>,
        generation: Option<u64>,
    },
    Close {
        reason: String,
    },
}

pub(super) struct Envelope {
    pub(super) id: String,
    kind: String,
    data: Map<String, Value>,
}

impl Envelope {
    pub(super) fn command(&self) -> Result<BrowserCommand, Rejection> {
        parse_command(&self.kind, &self.data)
    }
}

#[derive(Debug)]
pub(super) struct Rejection {
    pub(super) message: String,
    pub(super) code: Option<&'static str>,
}

impl Rejection {
    pub(super) fn plain(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
        }
    }

    pub(super) fn invalid(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: Some(CODE_COMMAND_INVALID),
        }
    }
}

pub(super) fn parse_envelope(text: &str) -> Result<Envelope, Rejection> {
    let value: Value = serde_json::from_str(text)
        .map_err(|_| Rejection::plain("RTC gateway message must be valid JSON"))?;
    let envelope = value
        .as_object()
        .ok_or_else(|| Rejection::plain("RTC gateway message must be an object"))?;
    let id = trimmed_text(envelope, "id");
    let kind = trimmed_text(envelope, "type");
    let data = envelope.get("data").and_then(Value::as_object);
    let (Some(id), Some(kind), Some(data)) = (id, kind, data) else {
        return Err(Rejection::plain(
            "RTC gateway message requires id, type, and object data",
        ));
    };
    Ok(Envelope {
        id,
        kind,
        data: data.clone(),
    })
}

fn parse_command(kind: &str, data: &Map<String, Value>) -> Result<BrowserCommand, Rejection> {
    match kind {
        "rtc.offer" => parse_offer(data),
        "rtc.ice_candidate" => parse_candidate(data),
        "rtc.close" => Ok(BrowserCommand::Close {
            reason: trimmed_text(data, "reason").unwrap_or_else(|| DEFAULT_CLOSE_REASON.to_owned()),
        }),
        other => Err(Rejection::plain(format!(
            "Unsupported RTC gateway message type: {other}"
        ))),
    }
}

fn parse_offer(data: &Map<String, Value>) -> Result<BrowserCommand, Rejection> {
    let generation = generation(data, "rtc.offer")?;
    let offer = data.get("offer").and_then(Value::as_object);
    let sdp = offer
        .filter(|offer| offer.get("type").and_then(Value::as_str) == Some("offer"))
        .and_then(|offer| offer.get("sdp"))
        .and_then(Value::as_str)
        .filter(|sdp| !sdp.trim().is_empty())
        .ok_or_else(|| Rejection::plain("rtc.offer requires a non-empty SDP offer"))?;
    Ok(BrowserCommand::Offer(BrowserOffer {
        sdp: sdp.to_owned(),
        restart: restart(data)?,
        generation,
    }))
}

fn parse_candidate(data: &Map<String, Value>) -> Result<BrowserCommand, Rejection> {
    let generation = generation(data, "rtc.ice_candidate")?;
    let candidate = match data.get("candidate") {
        None | Some(Value::Null) => None,
        Some(value) => Some(candidate_from(value)?),
    };
    Ok(BrowserCommand::Candidate {
        candidate,
        generation,
    })
}

fn candidate_from(value: &Value) -> Result<IceCandidate, Rejection> {
    let invalid = || Rejection::plain("rtc.ice_candidate requires a candidate object or null");
    let object = value.as_object().ok_or_else(invalid)?;
    let candidate = text_field(object, "candidate").ok_or_else(invalid)?;
    Ok(IceCandidate {
        candidate,
        sdp_mid: text_field(object, "sdpMid"),
        sdp_m_line_index: line_index(object)?,
        username_fragment: text_field(object, "usernameFragment"),
        generation: None,
    })
}

fn line_index(object: &Map<String, Value>) -> Result<Option<u32>, Rejection> {
    match object.get("sdpMLineIndex") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .and_then(|index| u32::try_from(index).ok())
            .map(Some)
            .ok_or_else(|| Rejection::invalid("rtc.ice_candidate sdpMLineIndex must be a u32")),
    }
}

fn restart(data: &Map<String, Value>) -> Result<bool, Rejection> {
    match data.get("restart") {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(Rejection::invalid("rtc.offer restart must be a boolean")),
    }
}

fn generation(data: &Map<String, Value>, command: &str) -> Result<Option<u64>, Rejection> {
    let Some(value) = data.get("generation") else {
        return Ok(None);
    };
    value
        .as_u64()
        .filter(|number| (1..=MAX_SAFE_INTEGER).contains(number))
        .map(Some)
        .ok_or_else(|| {
            Rejection::invalid(format!(
                "{command} generation must be a positive safe integer"
            ))
        })
}

fn trimmed_text(object: &Map<String, Value>, key: &str) -> Option<String> {
    let text = object.get(key)?.as_str()?.trim();
    Some(text.to_owned()).filter(|text| !text.is_empty())
}

fn text_field(object: &Map<String, Value>, key: &str) -> Option<String> {
    object.get(key)?.as_str().map(ToOwned::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_request(text: &str) -> Result<BrowserCommand, Rejection> {
        parse_envelope(text)?.command()
    }

    fn offer_with(generation: &str) -> String {
        format!(
            r#"{{"id":"offer-1","type":"rtc.offer","data":{{"offer":{{"type":"offer","sdp":"v=0"}}{generation}}}}}"#
        )
    }

    #[test]
    fn offer_generation_is_carried_verbatim() {
        let command = parse_request(&offer_with(r#","generation":3"#)).unwrap();
        let BrowserCommand::Offer(BrowserOffer { generation, .. }) = command else {
            panic!("input offer: got a different command");
        };
        assert_eq!(
            generation,
            Some(3),
            "input generation 3: got {generation:?}"
        );
    }

    #[test]
    fn malformed_generations_are_rejected_as_invalid() {
        for bad in ["0", "1.5", "\"2\"", "9007199254740992"] {
            let rejection = parse_request(&offer_with(&format!(r#","generation":{bad}"#)))
                .err()
                .unwrap_or_else(|| panic!("generation {bad}: got accepted, want rejected"));
            assert_eq!(
                rejection.code,
                Some(CODE_COMMAND_INVALID),
                "generation {bad}: got {rejection:?}, want command_invalid"
            );
        }
    }

    #[test]
    fn offers_must_be_offers_with_sdp() {
        let wrong_type =
            r#"{"id":"a","type":"rtc.offer","data":{"offer":{"type":"answer","sdp":"x"}}}"#;
        let blank = r#"{"id":"a","type":"rtc.offer","data":{"offer":{"type":"offer","sdp":"  "}}}"#;
        for text in [wrong_type, blank] {
            assert!(
                parse_request(text).is_err(),
                "input {text}: got accepted, want rejected"
            );
        }
    }

    #[test]
    fn null_candidate_means_end_of_candidates() {
        let text =
            r#"{"id":"c","type":"rtc.ice_candidate","data":{"candidate":null,"generation":2}}"#;
        let command = parse_request(text).unwrap();
        assert!(
            matches!(
                command,
                BrowserCommand::Candidate {
                    candidate: None,
                    generation: Some(2)
                }
            ),
            "input {text}: got a different command"
        );
    }
}
