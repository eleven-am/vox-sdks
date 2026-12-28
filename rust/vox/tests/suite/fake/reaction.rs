//! The scripted conversation behaviour shared by the fake's Converse and Control streams.

use super::proto;
use super::proto::converse_server_message::Msg;

pub const BAD_MODEL: &str = "bad-model";
pub const REJECT_PREFIX: &str = "reject-";
pub const SILENT_PREFIX: &str = "silent-";
pub const END_STREAM: &str = "end-stream";
pub const UNKNOWN_VARIANT_VOICE: &str = "unknown-variant";
pub const MALFORMED_FIRST_VOICE: &str = "malformed-first";
pub const HOLD_OPEN_VOICE: &str = "hold-open";
pub const MANY_UNKNOWN_VOICE: &str = "many-unknown";
const UNKNOWN_MESSAGES: usize = 5_000;

pub enum Command {
    SessionUpdate(proto::ConversationSessionUpdate),
    Start(proto::ConversationResponseStart),
    Delta(proto::ConversationResponseDelta),
    Commit(proto::ConversationResponseCommit),
    Cancel(proto::ConversationResponseCancel),
}

pub struct Reaction {
    pub messages: Vec<proto::ConverseServerMessage>,
    pub end: bool,
}

fn message(msg: Msg) -> proto::ConverseServerMessage {
    proto::ConverseServerMessage { msg: Some(msg) }
}

fn reply(msg: Msg) -> Reaction {
    Reaction {
        messages: vec![message(msg)],
        end: false,
    }
}

pub fn react(command: Command) -> Reaction {
    match command {
        Command::SessionUpdate(update) if update.voice == UNKNOWN_VARIANT_VOICE => Reaction {
            messages: vec![
                proto::ConverseServerMessage { msg: None },
                message(session_update(update)),
            ],
            end: false,
        },
        Command::SessionUpdate(update) if update.voice == MANY_UNKNOWN_VOICE => {
            let mut messages = vec![proto::ConverseServerMessage { msg: None }; UNKNOWN_MESSAGES];
            messages.push(message(session_update(update)));
            Reaction {
                messages,
                end: false,
            }
        }
        Command::SessionUpdate(update) if update.voice == MALFORMED_FIRST_VOICE => {
            reply(Msg::ResponseCreated(malformed_response_created()))
        }
        Command::SessionUpdate(update) => reply(session_update(update)),
        Command::Start(start) => start_response(start),
        Command::Delta(delta) => reply(Msg::AudioDelta(proto::ConversationAudioDelta {
            audio: delta.delta.into_bytes(),
            sample_rate: 24_000,
            response_id: format!("resp-{}", delta.generation_id),
            sequence: 0,
        })),
        Command::Commit(commit) => reply(Msg::ResponseDone(proto::ConversationResponseDone {
            response_id: format!("resp-{}", commit.generation_id),
            generation_id: commit.generation_id,
        })),
        Command::Cancel(cancel) => cancel_response(cancel),
    }
}

pub fn transcript_for_audio(bytes: usize, rate: u32) -> proto::ConverseServerMessage {
    message(Msg::TranscriptDone(proto::ConversationTranscriptDone {
        transcript: format!("heard {bytes} bytes at {rate}"),
        language: "en".to_owned(),
        ..Default::default()
    }))
}

fn session_update(update: proto::ConversationSessionUpdate) -> Msg {
    if update.stt_model == BAD_MODEL {
        return Msg::Error(proto::ConversationError {
            message: "unknown model".to_owned(),
            code: "command_invalid".to_owned(),
            recoverable: true,
            generation_id: String::new(),
        });
    }
    Msg::SessionCreated(proto::ConversationSessionCreated {
        stt_model: update.stt_model,
        voice: update.voice,
        sample_rate: update.sample_rate,
        turn_previews: update.turn_previews,
        turn_profile: update.turn_profile,
        ..Default::default()
    })
}

fn start_response(start: proto::ConversationResponseStart) -> Reaction {
    let generation = start.generation_id.clone();
    if generation.starts_with(SILENT_PREFIX) {
        return Reaction {
            messages: vec![],
            end: false,
        };
    }
    if generation.starts_with(REJECT_PREFIX) {
        return reply(Msg::Error(proto::ConversationError {
            message: "user is speaking".to_owned(),
            code: "response_rejected_user_speech".to_owned(),
            recoverable: true,
            generation_id: generation,
        }));
    }
    reply(Msg::ResponseCreated(proto::ConversationResponseCreated {
        response_id: format!("resp-{generation}"),
        generation_id: generation,
        output: Some(start.output.unwrap_or_default()),
        supersedes_generation_id: start.supersedes_generation_id,
    }))
}

fn cancel_response(cancel: proto::ConversationResponseCancel) -> Reaction {
    Reaction {
        end: cancel.generation_id == END_STREAM,
        messages: vec![message(Msg::ResponseCancelled(
            proto::ConversationResponseCancelled {
                response_id: format!("resp-{}", cancel.generation_id),
                generation_id: cancel.generation_id,
                reason: "client".to_owned(),
                superseded_by_generation_id: String::new(),
            },
        ))],
    }
}

fn malformed_response_created() -> proto::ConversationResponseCreated {
    let not_a_number = prost_types::Value {
        kind: Some(prost_types::value::Kind::NumberValue(f64::NAN)),
    };
    proto::ConversationResponseCreated {
        response_id: "resp".to_owned(),
        generation_id: "gen".to_owned(),
        output: Some(proto::ConversationResponseOutput {
            params: Some(prost_types::Struct {
                fields: [("x".to_owned(), not_a_number)].into(),
            }),
            ..Default::default()
        }),
        supersedes_generation_id: String::new(),
    }
}
