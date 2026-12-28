//! The typed version 2 speech context Vox attaches to final transcripts.
//!
//! Malformed or unsupported speech context is omitted without dropping the transcript, the
//! behaviour every Vox SDK shares through `fixtures/speech-context-v2.json`.

use crate::json::from_struct;
use serde::{Deserialize, Serialize};

const SCHEMA_VERSION: u8 = 2;

/// Whether every analysis track completed.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SpeechContextStatus {
    /// Both the speaker and the sounds tracks are present.
    Complete,
    /// Exactly one track is unavailable.
    Partial,
    /// Both tracks are unavailable.
    Failed,
}

/// An analysis track that may be unavailable.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SpeechContextTrack {
    /// Emotion and vocal-style spans.
    Speaker,
    /// Non-speech sound spans.
    Sounds,
}

/// A labelled time span within the audio.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SpeechContextSpan {
    /// What was detected, such as an emotion name.
    pub label: String,
    /// Span start in milliseconds from the start of the audio.
    pub start_ms: u64,
    /// Span end in milliseconds; always after `start_ms`.
    pub end_ms: u64,
}

/// A detected sound with its confidence.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SpeechContextSoundSpan {
    /// The label and time range of the sound.
    #[serde(flatten)]
    pub span: SpeechContextSpan,
    /// Confidence between 0 and 1 inclusive.
    pub score: f64,
}

/// Emotions, vocal style and sounds detected in a transcript's audio.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SpeechContext {
    /// Always 2; any other version is rejected.
    pub schema_version: u8,
    /// Which tracks are present.
    pub status: SpeechContextStatus,
    /// Emotion spans; present unless the speaker track is unavailable.
    #[serde(default)]
    pub emotions: Option<Vec<SpeechContextSpan>>,
    /// Vocal-style spans; present unless the speaker track is unavailable.
    #[serde(default)]
    pub vocal: Option<Vec<SpeechContextSpan>>,
    /// Sound spans; present unless the sounds track is unavailable.
    #[serde(default)]
    pub sounds: Option<Vec<SpeechContextSoundSpan>>,
    /// Tracks that could not be analysed.
    #[serde(default)]
    pub unavailable: Option<Vec<SpeechContextTrack>>,
}

impl SpeechContext {
    pub(crate) fn from_wire(wire: Option<prost_types::Struct>) -> Option<Self> {
        let object = from_struct(wire?).ok()?;
        let context: Self = serde_json::from_value(serde_json::Value::Object(object)).ok()?;
        context.validate().ok()?;
        Some(context)
    }

    fn validate(&self) -> std::result::Result<(), &'static str> {
        if self.schema_version != SCHEMA_VERSION {
            return Err("schema_version must be 2");
        }
        let spans_valid = spans_are_valid(self.emotions.as_deref())
            && spans_are_valid(self.vocal.as_deref())
            && sounds_are_valid(self.sounds.as_deref());
        if !spans_valid {
            return Err("spans need a label, an end after the start, and scores in 0..=1");
        }
        let unavailable = self.unavailable.as_deref().unwrap_or_default();
        if has_duplicates(unavailable) {
            return Err("unavailable lists a track twice");
        }
        if !self.shape_matches_status(unavailable) {
            return Err("tracks present do not match status");
        }
        Ok(())
    }

    fn shape_matches_status(&self, unavailable: &[SpeechContextTrack]) -> bool {
        let speaker_gone = unavailable.contains(&SpeechContextTrack::Speaker);
        let sounds_gone = unavailable.contains(&SpeechContextTrack::Sounds);
        let speaker_absent = self.emotions.is_none() && self.vocal.is_none();
        let speaker_present = self.emotions.is_some() && self.vocal.is_some();
        match self.status {
            SpeechContextStatus::Complete => {
                speaker_present && self.sounds.is_some() && self.unavailable.is_none()
            }
            SpeechContextStatus::Partial => {
                unavailable.len() == 1
                    && speaker_gone == speaker_absent
                    && sounds_gone == self.sounds.is_none()
                    && (speaker_gone || speaker_present)
            }
            SpeechContextStatus::Failed => {
                unavailable.len() == 2
                    && speaker_gone
                    && sounds_gone
                    && speaker_absent
                    && self.sounds.is_none()
            }
        }
    }
}

fn span_is_valid(span: &SpeechContextSpan) -> bool {
    !span.label.is_empty() && span.end_ms > span.start_ms
}

fn spans_are_valid(spans: Option<&[SpeechContextSpan]>) -> bool {
    spans.unwrap_or_default().iter().all(span_is_valid)
}

fn sounds_are_valid(sounds: Option<&[SpeechContextSoundSpan]>) -> bool {
    sounds.unwrap_or_default().iter().all(|sound| {
        span_is_valid(&sound.span) && sound.score.is_finite() && (0.0..=1.0).contains(&sound.score)
    })
}

fn has_duplicates(tracks: &[SpeechContextTrack]) -> bool {
    tracks
        .iter()
        .enumerate()
        .any(|(index, track)| tracks[..index].contains(track))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::to_struct;
    use serde_json::{Value, json};

    fn decode(value: Value) -> Option<SpeechContext> {
        SpeechContext::from_wire(Some(to_struct(value.as_object().unwrap())))
    }

    #[test]
    fn the_canonical_fixture_decodes() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../fixtures/speech-context-v2.json")).unwrap();
        let context = decode(fixture).expect("canonical fixture must decode");
        assert_eq!(context.status, SpeechContextStatus::Complete);
        assert_eq!(
            context.sounds.as_ref().map(Vec::len),
            Some(2),
            "got {context:?}"
        );
    }

    #[test]
    fn malformed_contexts_are_omitted() {
        let bad = [
            json!({"schema_version": 1, "status": "complete", "emotions": [], "vocal": [], "sounds": []}),
            json!({"schema_version": 2, "status": "complete", "emotions": [], "vocal": []}),
            json!({"schema_version": 2, "status": "failed", "unavailable": ["speaker"]}),
            json!({"schema_version": 2, "status": "complete", "emotions": [{"label": "", "start_ms": 0, "end_ms": 5}], "vocal": [], "sounds": []}),
        ];
        for input in bad {
            assert!(
                decode(input.clone()).is_none(),
                "input {input}: got a context, want none"
            );
        }
    }

    #[test]
    fn partial_and_failed_shapes_decode() {
        let partial = json!({"schema_version": 2, "status": "partial", "sounds": [], "unavailable": ["speaker"]});
        let failed =
            json!({"schema_version": 2, "status": "failed", "unavailable": ["speaker", "sounds"]});
        for input in [partial, failed] {
            assert!(
                decode(input.clone()).is_some(),
                "input {input}: got none, want a context"
            );
        }
    }
}
