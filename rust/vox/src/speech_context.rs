//! The typed version 2 speech context Vox attaches to final transcripts.
//!
//! Malformed or unsupported speech context is omitted without dropping the transcript, the
//! behaviour every Vox SDK shares through `fixtures/speech-context-v2.json`.

use crate::json::from_struct;
use serde::{Deserialize, Serialize};

const SCHEMA_VERSION: u8 = 2;
const HEADER_KEYS: [&str; 2] = ["schema_version", "status"];
const UNAVAILABLE_KEY: &str = "unavailable";
const SPAN_KEYS: &[&str] = &["label", "start_ms", "end_ms"];
const SOUND_KEYS: &[&str] = &["label", "start_ms", "end_ms", "score"];
const TRACKS: [(&str, &[&str]); 3] = [
    ("emotions", SPAN_KEYS),
    ("vocal", SPAN_KEYS),
    ("sounds", SOUND_KEYS),
];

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
    /// Always 2; a context with any other version is omitted.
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
        let object = from_struct(known_fields_only(wire?)).ok()?;
        if has_explicit_null(&object) {
            return None;
        }
        let context: Self = serde_json::from_value(serde_json::Value::Object(object)).ok()?;
        context.is_valid().then_some(context)
    }

    fn is_valid(&self) -> bool {
        let spans_valid = spans_are_valid(self.emotions.as_deref())
            && spans_are_valid(self.vocal.as_deref())
            && sounds_are_valid(self.sounds.as_deref());
        let unavailable = self.unavailable.as_deref().unwrap_or_default();
        self.schema_version == SCHEMA_VERSION
            && spans_valid
            && !has_duplicates(unavailable)
            && self.shape_matches_status(unavailable)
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

fn is_context_key(key: &str) -> bool {
    HEADER_KEYS.contains(&key)
        || key == UNAVAILABLE_KEY
        || TRACKS.iter().any(|(track, _)| *track == key)
}

fn known_fields_only(mut wire: prost_types::Struct) -> prost_types::Struct {
    wire.fields.retain(|key, _| is_context_key(key));
    for (track, span_keys) in TRACKS {
        retain_span_keys(&mut wire, track, span_keys);
    }
    wire
}

fn retain_span_keys(wire: &mut prost_types::Struct, track: &str, span_keys: &[&str]) {
    let Some(prost_types::value::Kind::ListValue(list)) = wire
        .fields
        .get_mut(track)
        .and_then(|value| value.kind.as_mut())
    else {
        return;
    };
    for item in &mut list.values {
        if let Some(prost_types::value::Kind::StructValue(span)) = item.kind.as_mut() {
            span.fields
                .retain(|key, _| span_keys.contains(&key.as_str()));
        }
    }
}

fn has_explicit_null(object: &serde_json::Map<String, serde_json::Value>) -> bool {
    TRACKS
        .iter()
        .map(|(track, _)| *track)
        .chain([UNAVAILABLE_KEY])
        .any(|key| object.get(key).is_some_and(serde_json::Value::is_null))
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
            serde_json::from_str(include_str!("../fixtures/speech-context-v2.json")).unwrap();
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
    fn an_explicit_null_track_is_omitted_like_every_other_sdk() {
        let bad = [
            json!({"schema_version": 2, "status": "partial", "emotions": null, "sounds": [], "unavailable": ["speaker"]}),
            json!({"schema_version": 2, "status": "partial", "vocal": null, "sounds": [], "unavailable": ["speaker"]}),
            json!({"schema_version": 2, "status": "partial", "emotions": [], "vocal": [], "sounds": null, "unavailable": ["sounds"]}),
            json!({"schema_version": 2, "status": "failed", "emotions": null, "unavailable": ["speaker", "sounds"]}),
            json!({"schema_version": 2, "status": "failed", "vocal": null, "unavailable": ["speaker", "sounds"]}),
            json!({"schema_version": 2, "status": "failed", "sounds": null, "unavailable": ["speaker", "sounds"]}),
            json!({"schema_version": 2, "status": "complete", "emotions": [], "vocal": [], "sounds": [], "unavailable": null}),
            json!({"schema_version": 2, "status": "partial", "emotions": [], "vocal": [], "unavailable": null}),
        ];
        let accepted: Vec<String> = bad
            .iter()
            .filter(|input| decode((*input).clone()).is_some())
            .map(Value::to_string)
            .collect();
        assert!(
            accepted.is_empty(),
            "got contexts for {accepted:?}, want none"
        );
    }

    fn with_extra_number(mut wire: prost_types::Struct, number: f64) -> prost_types::Struct {
        let value = prost_types::Value {
            kind: Some(prost_types::value::Kind::NumberValue(number)),
        };
        wire.fields.insert("future".to_owned(), value);
        wire
    }

    #[test]
    fn unknown_keys_with_unrepresentable_values_do_not_discard_a_valid_context() {
        let valid =
            json!({"schema_version": 2, "status": "failed", "unavailable": ["speaker", "sounds"]});
        let wire = to_struct(valid.as_object().unwrap());
        for number in [f64::NAN, f64::INFINITY] {
            let context = SpeechContext::from_wire(Some(with_extra_number(wire.clone(), number)));
            assert!(
                context.is_some(),
                "input: a valid failed context plus an unknown key holding {number}; got none, want a context"
            );
        }
    }

    #[test]
    fn an_unknown_key_inside_a_span_does_not_discard_a_valid_context() {
        let valid = json!({"schema_version": 2, "status": "partial", "unavailable": ["speaker"], "sounds": [{"label": "rain", "start_ms": 0, "end_ms": 8, "score": 0.6}]});
        let mut wire = to_struct(valid.as_object().unwrap());
        let list = wire
            .fields
            .get_mut("sounds")
            .and_then(|value| value.kind.as_mut());
        let Some(prost_types::value::Kind::ListValue(list)) = list else {
            panic!("sounds must be a list");
        };
        let Some(prost_types::value::Kind::StructValue(span)) = list.values[0].kind.as_mut() else {
            panic!("the sound must be an object");
        };
        let future = prost_types::Value {
            kind: Some(prost_types::value::Kind::NumberValue(f64::NAN)),
        };
        span.fields.insert("future".to_owned(), future);
        assert!(
            SpeechContext::from_wire(Some(wire)).is_some(),
            "input: a valid partial context whose sound span has an unknown key holding NaN; got none, want a context"
        );
    }

    #[test]
    fn a_score_on_an_emotion_span_is_an_unknown_key_and_cannot_discard_the_context() {
        let valid = json!({"schema_version": 2, "status": "partial", "unavailable": ["sounds"], "emotions": [{"label": "calm", "start_ms": 0, "end_ms": 8}], "vocal": []});
        let mut wire = to_struct(valid.as_object().unwrap());
        let list = wire
            .fields
            .get_mut("emotions")
            .and_then(|value| value.kind.as_mut());
        let Some(prost_types::value::Kind::ListValue(list)) = list else {
            panic!("emotions must be a list");
        };
        let Some(prost_types::value::Kind::StructValue(span)) = list.values[0].kind.as_mut() else {
            panic!("the emotion must be an object");
        };
        let score = prost_types::Value {
            kind: Some(prost_types::value::Kind::NumberValue(f64::NAN)),
        };
        span.fields.insert("score".to_owned(), score);
        assert!(
            SpeechContext::from_wire(Some(wire)).is_some(),
            "input: a valid partial context whose emotion span has a score holding NaN; got none, want a context"
        );
    }

    #[test]
    fn an_unset_value_in_a_known_field_omits_the_context() {
        let valid = json!({"schema_version": 2, "status": "complete", "emotions": [], "vocal": [], "sounds": []});
        for key in ["status", "emotions", "sounds"] {
            let mut wire = to_struct(valid.as_object().unwrap());
            wire.fields
                .insert(key.to_owned(), prost_types::Value { kind: None });
            assert!(
                SpeechContext::from_wire(Some(wire)).is_none(),
                "input: a complete context whose {key} holds an unset Value; got a context, want none"
            );
        }
    }

    #[test]
    fn a_non_finite_sound_score_omits_the_context() {
        let valid = json!({"schema_version": 2, "status": "complete", "emotions": [], "vocal": [], "sounds": [{"label": "bang", "start_ms": 0, "end_ms": 5, "score": 0.5}]});
        for number in [f64::NAN, f64::INFINITY] {
            let mut wire = to_struct(valid.as_object().unwrap());
            let Some(prost_types::value::Kind::ListValue(list)) = wire
                .fields
                .get_mut("sounds")
                .and_then(|value| value.kind.as_mut())
            else {
                panic!("sounds must be a list");
            };
            let Some(prost_types::value::Kind::StructValue(sound)) = list.values[0].kind.as_mut()
            else {
                panic!("the sound must be an object");
            };
            let score = prost_types::Value {
                kind: Some(prost_types::value::Kind::NumberValue(number)),
            };
            sound.fields.insert("score".to_owned(), score);
            assert!(
                SpeechContext::from_wire(Some(wire)).is_none(),
                "input: a complete context whose sound score is {number}; got a context, want none"
            );
        }
    }

    #[test]
    fn sound_scores_of_exactly_zero_and_one_are_accepted() {
        for score in [0.0, 1.0] {
            let input = json!({"schema_version": 2, "status": "complete", "emotions": [], "vocal": [], "sounds": [{"label": "bang", "start_ms": 0, "end_ms": 5, "score": score}]});
            let context = decode(input.clone());
            assert_eq!(
                context
                    .and_then(|context| context.sounds)
                    .map(|sounds| sounds[0].score),
                Some(score),
                "input {input}: want a context whose sound score is {score}"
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
