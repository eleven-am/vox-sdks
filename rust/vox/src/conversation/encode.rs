//! Conversion of [`Command`] values into the two protobuf client messages that carry them.

use super::command::{Command, ResponseOutput, ResponseStart, SessionConfig};
use crate::json::to_struct;
use crate::proto;
use crate::proto::converse_client_message::Msg as ConverseMsg;
use crate::proto::rtc_control_client_message::Msg as RtcMsg;

impl From<Command> for proto::ConverseClientMessage {
    fn from(command: Command) -> Self {
        let msg = match command {
            Command::Configure(config) => ConverseMsg::SessionUpdate(session_update(config)),
            Command::StartResponse(start) => ConverseMsg::ResponseStart(response_start(start)),
            Command::AppendText { text, generation } => {
                ConverseMsg::ResponseDelta(response_delta(text, generation))
            }
            Command::Commit { generation } => {
                ConverseMsg::ResponseCommit(response_commit(generation))
            }
            Command::Cancel { generation } => {
                ConverseMsg::ResponseCancel(response_cancel(generation))
            }
        };
        Self { msg: Some(msg) }
    }
}

impl From<Command> for proto::RtcControlClientMessage {
    fn from(command: Command) -> Self {
        let msg = match command {
            Command::Configure(config) => RtcMsg::SessionUpdate(session_update(config)),
            Command::StartResponse(start) => RtcMsg::ResponseStart(response_start(start)),
            Command::AppendText { text, generation } => {
                RtcMsg::ResponseDelta(response_delta(text, generation))
            }
            Command::Commit { generation } => RtcMsg::ResponseCommit(response_commit(generation)),
            Command::Cancel { generation } => RtcMsg::ResponseCancel(response_cancel(generation)),
        };
        Self { msg: Some(msg) }
    }
}

fn session_update(config: SessionConfig) -> proto::ConversationSessionUpdate {
    proto::ConversationSessionUpdate {
        stt_model: config.stt_model.unwrap_or_default(),
        tts_model: config.tts_model.unwrap_or_default(),
        voice: config.voice.unwrap_or_default(),
        language: config.language.unwrap_or_default(),
        sample_rate: config.sample_rate.unwrap_or_default(),
        policy: None,
        vad_backend: String::new(),
        turn_detector: String::new(),
        turn_profile: config.turn_profile.unwrap_or_default(),
        include_word_timestamps: config.include_word_timestamps,
        speech_context: config.speech_context,
        turn_previews: config.turn_previews,
    }
}

fn response_start(start: ResponseStart) -> proto::ConversationResponseStart {
    proto::ConversationResponseStart {
        allow_interruptions: start.allow_interruptions,
        generation_id: start.generation_id.unwrap_or_default(),
        output: start.output.map(output_message),
        supersedes_generation_id: start.supersedes_generation_id.unwrap_or_default(),
    }
}

fn output_message(output: ResponseOutput) -> proto::ConversationResponseOutput {
    proto::ConversationResponseOutput {
        model: output.model,
        voice: output.voice,
        language: output.language,
        speed: output.speed,
        params: output.params.as_ref().map(to_struct),
    }
}

fn response_delta(text: String, generation: Option<String>) -> proto::ConversationResponseDelta {
    proto::ConversationResponseDelta {
        delta: text,
        allow_interruptions: None,
        generation_id: generation.unwrap_or_default(),
    }
}

fn response_commit(generation: Option<String>) -> proto::ConversationResponseCommit {
    proto::ConversationResponseCommit {
        generation_id: generation.unwrap_or_default(),
    }
}

fn response_cancel(generation: Option<String>) -> proto::ConversationResponseCancel {
    proto::ConversationResponseCancel {
        generation_id: generation.unwrap_or_default(),
    }
}
