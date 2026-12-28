//! Events and signaling types of a WebRTC call.

use crate::conversation::{ErrorCode, Event, event_from, non_empty};
use crate::error::{Error, Result};
use crate::proto;
use crate::proto::rtc_control_server_message::Msg;

/// An ICE candidate, as sent to and received from Vox.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IceCandidate {
    /// The candidate line.
    pub candidate: String,
    /// Media stream identification tag.
    pub sdp_mid: Option<String>,
    /// Index of the media description.
    pub sdp_m_line_index: Option<u32>,
    /// ICE username fragment.
    pub username_fragment: Option<String>,
    /// The negotiation generation the candidate belongs to.
    pub generation: Option<u64>,
}

/// A signaling failure reported by Vox.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignalingError {
    /// Why signaling failed.
    pub code: ErrorCode,
    /// Human-readable description; not stable API.
    pub message: String,
    /// Whether the session remains usable.
    pub recoverable: bool,
    /// The response generation the error concerns, when it concerns one.
    pub generation_id: Option<String>,
    /// The negotiation generation the error concerns, when it concerns one.
    pub generation: Option<u64>,
}

/// One event of a WebRTC call, in the order Vox sent it.
///
/// `ResponseDone` inside [`RtcEvent::Conversation`] means Vox sent the last packet of a response,
/// not that the device has played it.
#[derive(Debug, Clone, PartialEq)]
pub enum RtcEvent {
    /// A conversation event, shared with the PCM call.
    Conversation(Event),
    /// Vox's answer to an offer.
    Answer {
        /// The answer SDP.
        sdp: String,
        /// The negotiation generation of the offer.
        generation: Option<u64>,
    },
    /// A trickled Vox ICE candidate.
    Candidate(IceCandidate),
    /// Vox has no more candidates for the negotiation.
    CandidatesComplete {
        /// The negotiation generation.
        generation: Option<u64>,
    },
    /// An application event the browser sent on its data channel.
    BrowserEvent {
        /// The event name.
        name: String,
        /// The event payload as JSON text.
        json: String,
    },
    /// A signaling failure.
    SignalingError(SignalingError),
    /// The session ended.
    Closed {
        /// Why it ended.
        reason: String,
    },
    /// A Vox diagnostic such as a connection-state change.
    Wire {
        /// The wire event type, such as `rtc.connection_state`.
        kind: String,
        /// The payload as JSON text.
        payload_json: String,
    },
}

pub(crate) fn rtc_event_from(message: proto::RtcControlServerMessage) -> Result<Option<RtcEvent>> {
    let Some(msg) = message.msg else {
        return Ok(None);
    };
    let event = match msg {
        Msg::Attached(_) => return Err(Error::Protocol("Vox sent attached twice".to_owned())),
        Msg::Answer(answer) => answer_event(answer)?,
        Msg::Candidate(candidate) => RtcEvent::Candidate(candidate_from(candidate)),
        Msg::CandidatesComplete(complete) => RtcEvent::CandidatesComplete {
            generation: complete.generation,
        },
        Msg::Conversation(message) => match event_from(message)? {
            Some(event) => RtcEvent::Conversation(event),
            None => return Ok(None),
        },
        Msg::Error(error) => RtcEvent::SignalingError(signaling_error(error)),
        Msg::Closed(closed) => RtcEvent::Closed {
            reason: closed.reason,
        },
        Msg::BrowserEvent(event) => RtcEvent::BrowserEvent {
            json: valid_json(event.payload_json, &event.event)?,
            name: event.event,
        },
        Msg::Event(wire) => RtcEvent::Wire {
            payload_json: valid_json(wire.payload_json, &wire.r#type)?,
            kind: wire.r#type,
        },
    };
    Ok(Some(event))
}

fn valid_json(text: String, event: &str) -> Result<String> {
    serde_json::from_str::<serde::de::IgnoredAny>(&text).map_err(|cause| {
        Error::Protocol(format!("Vox sent {event} with malformed JSON: {cause}"))
    })?;
    Ok(text)
}

fn answer_event(answer: proto::RtcControlAnswer) -> Result<RtcEvent> {
    let description = answer
        .answer
        .ok_or_else(|| Error::Protocol("Vox sent an answer without a description".to_owned()))?;
    if description.r#type != "answer" {
        return Err(Error::Protocol(format!(
            "Vox sent a {:?} description where an answer was expected",
            description.r#type
        )));
    }
    Ok(RtcEvent::Answer {
        sdp: description.sdp,
        generation: answer.generation,
    })
}

pub(crate) fn candidate_from(candidate: proto::RtcIceCandidate) -> IceCandidate {
    IceCandidate {
        candidate: candidate.candidate,
        sdp_mid: candidate.sdp_mid,
        sdp_m_line_index: candidate.sdp_m_line_index,
        username_fragment: candidate.username_fragment,
        generation: candidate.generation,
    }
}

fn signaling_error(error: proto::RtcSignalingError) -> SignalingError {
    SignalingError {
        code: ErrorCode::from_wire(&error.code),
        message: error.message,
        recoverable: error.recoverable,
        generation_id: non_empty(error.generation_id),
        generation: error.generation,
    }
}

impl crate::conversation::pump::Incoming for RtcEvent {
    fn conversation_event(&mut self) -> Option<&mut Event> {
        match self {
            Self::Conversation(event) => Some(event),
            _ => None,
        }
    }

    fn end_detail(&self) -> Option<&str> {
        match self {
            Self::Closed { reason } => Some(reason),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_json_payloads_are_protocol_errors() {
        let browser = Msg::BrowserEvent(proto::RtcClientEvent {
            event: "chat".to_owned(),
            payload_json: "{not json".to_owned(),
        });
        let wire = Msg::Event(proto::RtcWireEvent {
            r#type: "rtc.connection_state".to_owned(),
            payload_json: "{not json".to_owned(),
        });
        for msg in [browser, wire] {
            let described = format!("{msg:?}");
            let decoded = rtc_event_from(proto::RtcControlServerMessage { msg: Some(msg) });
            assert!(
                matches!(decoded, Err(Error::Protocol(_))),
                "input {described}: got {decoded:?}, want Protocol"
            );
        }
    }
}
