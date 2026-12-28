//! Conversion of Vox's `ConverseServerMessage` into typed [`Event`] values.
//!
//! A message whose variant this SDK does not know decodes to `None` and is skipped.

use super::codes::{ErrorCode, TurnState};
use super::command::ResponseOutput;
use super::event::{
    AudioDelta, ErrorEvent, Event, Interruption, PlaybackCandidate, ResponseCreated,
    SessionCreated, TranscriptDone, TurnEouPredicted,
};
use super::policy::TurnPolicy;
use crate::error::{Error, Result};
use crate::json::from_struct;
use crate::proto;
use crate::proto::converse_server_message::Msg;
use crate::speech_context::SpeechContext;
use crate::transcription::word_from;

pub(crate) fn event_from(message: proto::ConverseServerMessage) -> Result<Option<Event>> {
    let Some(msg) = message.msg else {
        return Ok(None);
    };
    Ok(Some(match msg {
        Msg::SessionCreated(created) => Event::SessionCreated(session_created(created)),
        Msg::SpeechStarted(started) => Event::SpeechStarted {
            timestamp_ms: started.timestamp_ms,
        },
        Msg::SpeechStopped(stopped) => Event::SpeechStopped {
            timestamp_ms: stopped.timestamp_ms,
        },
        Msg::TranscriptDelta(delta) => transcript_delta(delta),
        Msg::TranscriptDone(done) => Event::TranscriptDone(transcript_done(done)),
        Msg::TurnPreview(preview) => turn_preview(preview),
        Msg::TurnPreviewRevoked(revoked) => Event::TurnPreviewRevoked {
            preview_id: revoked.preview_id,
        },
        Msg::TurnEouPredicted(predicted) => Event::TurnEouPredicted(eou_predicted(predicted)),
        Msg::StateChanged(changed) => state_changed(changed),
        Msg::ResponseCreated(created) => Event::ResponseCreated(response_created(created)?),
        Msg::ResponseCommitted(committed) => response_committed(committed),
        Msg::AudioDelta(delta) => Event::AudioDelta(audio_delta(delta)),
        Msg::AudioClear(clear) => audio_clear(clear),
        Msg::AudioSuspend(suspend) => Event::AudioSuspend(suspend_from(suspend)),
        Msg::AudioResume(resume) => Event::AudioResume(resume_from(resume)),
        Msg::InterruptionDetected(detected) => interruption_detected(detected),
        Msg::InterruptionFalsePositive(rejected) => interruption_rejected(rejected),
        Msg::ResponseCancelled(cancelled) => response_cancelled(cancelled),
        Msg::ResponseSpokenText(spoken) => response_spoken_text(spoken),
        Msg::ResponseDone(done) => response_done(done),
        Msg::Error(error) => Event::Error(error_event(error)),
    }))
}

fn transcript_delta(delta: proto::ConversationTranscriptDelta) -> Event {
    Event::TranscriptDelta {
        delta: delta.delta,
        start_ms: delta.start_ms,
        end_ms: delta.end_ms,
    }
}

fn turn_preview(preview: proto::ConversationTurnPreview) -> Event {
    Event::TurnPreview {
        preview_id: preview.preview_id,
        transcript: preview.transcript,
        start_ms: preview.start_ms,
        end_ms: preview.end_ms,
    }
}

fn state_changed(changed: proto::ConversationStateChanged) -> Event {
    Event::StateChanged {
        state: TurnState::from_wire(&changed.state),
        previous_state: TurnState::from_wire(&changed.previous_state),
    }
}

fn response_committed(committed: proto::ConversationResponseCommitted) -> Event {
    Event::ResponseCommitted {
        response_id: committed.response_id,
        generation_id: committed.generation_id,
    }
}

fn audio_clear(clear: proto::ConversationAudioClear) -> Event {
    Event::AudioClear {
        response_id: clear.response_id,
        generation_id: clear.generation_id,
        reason: clear.reason,
        superseded_by_generation_id: non_empty(clear.superseded_by_generation_id),
    }
}

fn response_cancelled(cancelled: proto::ConversationResponseCancelled) -> Event {
    Event::ResponseCancelled {
        response_id: cancelled.response_id,
        generation_id: cancelled.generation_id,
        reason: cancelled.reason,
        superseded_by_generation_id: non_empty(cancelled.superseded_by_generation_id),
    }
}

fn response_spoken_text(spoken: proto::ConversationResponseSpokenText) -> Event {
    Event::ResponseSpokenText {
        response_id: spoken.response_id,
        generation_id: spoken.generation_id,
        spoken_text: spoken.spoken_text,
        partial_status: spoken.partial_status,
        played_audio_ms: spoken.played_audio_ms,
    }
}

fn response_done(done: proto::ConversationResponseDone) -> Event {
    Event::ResponseDone {
        response_id: done.response_id,
        generation_id: done.generation_id,
    }
}

fn suspend_from(suspend: proto::ConversationAudioSuspend) -> PlaybackCandidate {
    PlaybackCandidate {
        response_id: suspend.response_id,
        candidate_id: suspend.candidate_id,
        generation_id: suspend.generation_id,
    }
}

fn resume_from(resume: proto::ConversationAudioResume) -> PlaybackCandidate {
    PlaybackCandidate {
        response_id: resume.response_id,
        candidate_id: resume.candidate_id,
        generation_id: resume.generation_id,
    }
}

fn interruption_detected(detected: proto::ConversationInterruptionDetected) -> Event {
    Event::InterruptionDetected(Interruption {
        response_id: detected.response_id,
        vad_active_ms: detected.vad_active_ms,
        partial_transcript: detected.partial_transcript,
        generation_id: detected.generation_id,
        reason: None,
    })
}

fn interruption_rejected(rejected: proto::ConversationInterruptionFalsePositive) -> Event {
    Event::InterruptionFalsePositive(Interruption {
        response_id: rejected.response_id,
        vad_active_ms: rejected.vad_active_ms,
        partial_transcript: rejected.partial_transcript,
        generation_id: rejected.generation_id,
        reason: non_empty(rejected.reason),
    })
}

fn session_created(created: proto::ConversationSessionCreated) -> SessionCreated {
    SessionCreated {
        turn_profile: created.turn_profile,
        policy: created.policy.map(TurnPolicy::from),
        turn_previews: created.turn_previews,
        turn_detector: created.turn_detector,
        stt_model: created.stt_model,
        tts_model: created.tts_model,
        voice: created.voice,
        language: created.language,
        sample_rate: created.sample_rate,
        vad_backend: created.vad_backend,
        include_word_timestamps: false,
        speech_context: false,
    }
}

fn transcript_done(done: proto::ConversationTranscriptDone) -> TranscriptDone {
    TranscriptDone {
        transcript: done.transcript,
        language: done.language,
        start_ms: done.start_ms,
        end_ms: done.end_ms,
        eou_probability: done.eou_probability,
        words: done.words.into_iter().map(word_from).collect(),
        speech_context: SpeechContext::from_wire(done.speech_context),
        preview_id: done.preview_id,
    }
}

fn eou_predicted(predicted: proto::ConversationTurnEouPredicted) -> TurnEouPredicted {
    TurnEouPredicted {
        probability: predicted.probability,
        threshold: predicted.threshold,
        decision: predicted.decision,
        action: predicted.action,
        delay_ms: predicted.delay_ms,
        turn_detector: predicted.turn_detector,
        start_ms: predicted.start_ms,
        end_ms: predicted.end_ms,
    }
}

fn response_created(created: proto::ConversationResponseCreated) -> Result<ResponseCreated> {
    Ok(ResponseCreated {
        response_id: created.response_id,
        generation_id: created.generation_id,
        output: created
            .output
            .map(output_from)
            .transpose()?
            .ok_or_else(|| Error::Protocol("response.created carries no output".to_owned()))?,
        supersedes_generation_id: non_empty(created.supersedes_generation_id),
    })
}

fn output_from(output: proto::ConversationResponseOutput) -> Result<ResponseOutput> {
    Ok(ResponseOutput {
        model: output.model,
        voice: output.voice,
        language: output.language,
        speed: output.speed,
        params: output.params.map(from_struct).transpose()?,
    })
}

fn audio_delta(delta: proto::ConversationAudioDelta) -> AudioDelta {
    AudioDelta {
        audio: delta.audio,
        sample_rate: delta.sample_rate,
        response_id: delta.response_id,
        sequence: delta.sequence,
    }
}

fn error_event(error: proto::ConversationError) -> ErrorEvent {
    ErrorEvent {
        message: error.message,
        code: ErrorCode::from_wire(&error.code),
        recoverable: error.recoverable,
        generation_id: non_empty(error.generation_id),
    }
}

pub(crate) fn non_empty(text: String) -> Option<String> {
    Some(text).filter(|value| !value.is_empty())
}
