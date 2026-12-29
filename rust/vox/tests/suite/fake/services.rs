//! The fake's unary services and synthesis stream.

use super::proto::*;
use super::{FakeVox, SESSION_ID};
use std::pin::Pin;
use tokio_stream::Stream;
use tonic::{Request, Response, Status};

pub const PCM_ECHO: &str = "old";
pub const UNKNOWN_FINAL: &str = "wrong";
pub const EXTRA_CHUNK: &str = "extra";
pub const HELD_MODEL: &str = "held";
pub const MISSING_MODEL: &str = "missing";
pub const MISSING_FINAL: &str = "missing";
pub const LATE_STATUS: &str = "late";
pub const KNOWN_VOICE: &str = "voice-known";
pub const FAILING_VOICE: &str = "voice-fails";
pub const BAD_RATE_VOICE: &str = "bad-rate";

fn unimplemented<T>() -> Result<Response<T>, Status> {
    Err(Status::unimplemented("not part of the fake"))
}

#[tonic::async_trait]
impl health_service_server::HealthService for FakeVox {
    async fn health(
        &self,
        request: Request<HealthRequest>,
    ) -> Result<Response<HealthResponse>, Status> {
        self.log.note("Health", &request);
        Ok(Response::new(HealthResponse {
            status: "ok".to_owned(),
            detail: Some("all engines loaded".to_owned()),
        }))
    }

    async fn list_loaded(
        &self,
        _: Request<ListLoadedRequest>,
    ) -> Result<Response<ListLoadedResponse>, Status> {
        unimplemented()
    }
}

#[tonic::async_trait]
impl model_service_server::ModelService for FakeVox {
    type PullStream = Pin<Box<dyn Stream<Item = Result<PullProgress, Status>> + Send>>;

    async fn pull(&self, _: Request<PullRequest>) -> Result<Response<Self::PullStream>, Status> {
        unimplemented()
    }

    async fn list(
        &self,
        request: Request<ListModelsRequest>,
    ) -> Result<Response<ListModelsResponse>, Status> {
        self.log.note("ListModels", &request);
        let model = |name: &str, kind: &str| ModelInfo {
            name: name.to_owned(),
            r#type: kind.to_owned(),
            format: "onnx".to_owned(),
            architecture: "transducer".to_owned(),
            size_bytes: 42,
            description: format!("{name} description"),
        };
        Ok(Response::new(ListModelsResponse {
            models: vec![model("parakeet", "stt"), model("kokoro", "tts")],
        }))
    }

    async fn show(&self, request: Request<ShowRequest>) -> Result<Response<ShowResponse>, Status> {
        self.log.note("ShowModel", &request);
        let name = request.into_inner().name;
        if name == HELD_MODEL {
            return std::future::pending().await;
        }
        if name == MISSING_MODEL {
            return Err(Status::not_found("no such model"));
        }
        Ok(Response::new(ShowResponse {
            name,
            config: [("rate".to_owned(), "16000".to_owned())].into(),
            layers: vec![LayerInfo {
                media_type: "application/onnx".to_owned(),
                digest: "sha256:abc".to_owned(),
                size: 7,
                filename: "model.onnx".to_owned(),
            }],
        }))
    }

    async fn delete(&self, _: Request<DeleteRequest>) -> Result<Response<DeleteResponse>, Status> {
        unimplemented()
    }
}

#[tonic::async_trait]
impl transcription_service_server::TranscriptionService for FakeVox {
    async fn transcribe(
        &self,
        request: Request<TranscribeRequest>,
    ) -> Result<Response<TranscribeResponse>, Status> {
        self.log.note("Transcribe", &request);
        let call = request.into_inner();
        let context = call.speech_context.then(|| speech_context("complete"));
        Ok(Response::new(TranscribeResponse {
            model: call.model.clone(),
            text: format!(
                "bytes={} model={} language={} words={} hint={} context={}",
                call.audio.len(),
                call.model,
                call.language,
                call.word_timestamps,
                call.format_hint,
                call.speech_context
            ),
            language: call.language,
            duration_ms: 1200,
            processing_ms: 90,
            segments: vec![TranscriptSegment {
                text: "segment".to_owned(),
                start_ms: 0,
                end_ms: 1200,
                words: vec![WordTimestamp {
                    word: "segment".to_owned(),
                    start_ms: 0,
                    end_ms: 1200,
                    confidence: Some(0.5),
                }],
            }],
            speech_context: context,
            ..Default::default()
        }))
    }

    async fn annotate(
        &self,
        _: Request<AnnotateRequest>,
    ) -> Result<Response<AnnotateResponse>, Status> {
        unimplemented()
    }
}

pub fn speech_context(status: &str) -> prost_types::Struct {
    let text = |value: &str| prost_types::Value {
        kind: Some(prost_types::value::Kind::StringValue(value.to_owned())),
    };
    let number = |value: f64| prost_types::Value {
        kind: Some(prost_types::value::Kind::NumberValue(value)),
    };
    let list = |values: Vec<prost_types::Value>| prost_types::Value {
        kind: Some(prost_types::value::Kind::ListValue(
            prost_types::ListValue { values },
        )),
    };
    let span = |label: &str| prost_types::Value {
        kind: Some(prost_types::value::Kind::StructValue(prost_types::Struct {
            fields: [
                ("label".to_owned(), text(label)),
                ("start_ms".to_owned(), number(0.0)),
                ("end_ms".to_owned(), number(500.0)),
            ]
            .into(),
        })),
    };
    prost_types::Struct {
        fields: [
            ("schema_version".to_owned(), number(2.0)),
            ("status".to_owned(), text(status)),
            ("emotions".to_owned(), list(vec![span("calm")])),
            ("vocal".to_owned(), list(vec![span("soft")])),
            ("sounds".to_owned(), list(vec![])),
        ]
        .into(),
    }
}

#[tonic::async_trait]
impl synthesis_service_server::SynthesisService for FakeVox {
    type SynthesizeStream = Pin<Box<dyn Stream<Item = Result<AudioChunk, Status>> + Send>>;

    async fn synthesize(
        &self,
        request: Request<SynthesizeRequest>,
    ) -> Result<Response<Self::SynthesizeStream>, Status> {
        self.log.note("Synthesize", &request);
        let call = request.into_inner();
        if call.format != SpeechFormat::Pcm as i32 {
            return Ok(Response::new(Box::pin(tokio_stream::iter(encoded(&call)))));
        }
        if call.voice == FAILING_VOICE {
            return Err(Status::internal("synthesis engine crashed"));
        }
        let params = call.params.map(|params| params.fields.len()).unwrap_or(0);
        let tag = format!(
            "{}|{}|{}|{}|{}|{}",
            call.input, call.model, call.voice, call.speed, params, call.language
        );
        self.log.record_control(format!("synthesize:{tag}"));
        let first_rate = if call.voice == BAD_RATE_VOICE {
            -1
        } else {
            24_000
        };
        let chunks = vec![
            Ok(AudioChunk {
                format: SpeechFormat::Pcm as i32,
                audio: floats(&[0.5, -0.5, 2.0]),
                sample_rate: first_rate,
                is_final: false,
            }),
            Ok(AudioChunk {
                format: SpeechFormat::Pcm as i32,
                audio: floats(&[0.0]),
                sample_rate: 24_000,
                is_final: true,
            }),
        ];
        Ok(Response::new(Box::pin(tokio_stream::iter(chunks))))
    }

    async fn list_voices(
        &self,
        request: Request<ListVoicesRequest>,
    ) -> Result<Response<ListVoicesResponse>, Status> {
        self.log.note("ListVoices", &request);
        let model = request.into_inner().model;
        let voice = |id: &str, model: &str| VoiceInfo {
            id: id.to_owned(),
            name: format!("{id} name"),
            language: "en".to_owned(),
            gender: "f".to_owned(),
            description: "voice".to_owned(),
            is_cloned: false,
            model: model.to_owned(),
        };
        let all = vec![voice("af_heart", "kokoro"), voice("other", "chatterbox")];
        let voices = all
            .into_iter()
            .filter(|voice| model.is_empty() || voice.model == model)
            .collect();
        Ok(Response::new(ListVoicesResponse { voices }))
    }

    async fn create_voice(
        &self,
        request: Request<CreateVoiceRequest>,
    ) -> Result<Response<CreateVoiceResponse>, Status> {
        self.log.note("CreateVoice", &request);
        let call = request.into_inner();
        Ok(Response::new(CreateVoiceResponse {
            voice: Some(VoiceInfo {
                id: format!("clone-{}", call.name),
                name: call.name,
                language: call.language,
                gender: call.gender,
                description: format!(
                    "{}|{}|{}",
                    call.audio.len(),
                    call.reference_text,
                    call.format_hint
                ),
                is_cloned: true,
                model: "chatterbox".to_owned(),
            }),
            created_at: 1_700_000_000,
        }))
    }

    async fn delete_voice(
        &self,
        request: Request<DeleteVoiceRequest>,
    ) -> Result<Response<DeleteVoiceResponse>, Status> {
        self.log.note("DeleteVoice", &request);
        let id = request.into_inner().id;
        Ok(Response::new(DeleteVoiceResponse {
            deleted: id == KNOWN_VOICE,
            id,
        }))
    }
}

#[tonic::async_trait]
impl rtc_service_server::RtcService for FakeVox {
    type ControlStream = super::streams::ControlStream;

    async fn create_session(
        &self,
        request: Request<RtcCreateSessionRequest>,
    ) -> Result<Response<RtcSessionBootstrap>, Status> {
        self.log.note("CreateSession", &request);
        let browser_events = request.into_inner().browser_events;
        self.log
            .record_control(format!("create:browser_events={browser_events:?}"));
        Ok(Response::new(RtcSessionBootstrap {
            session_id: SESSION_ID.to_owned(),
            expires_at: "2026-12-28T12:00:00Z".to_owned(),
            ice_servers: vec![RtcIceServer {
                urls: vec!["stun:stun.example:3478".to_owned()],
                username: String::new(),
                credential: String::new(),
            }],
            attach_ttl_seconds: 30,
        }))
    }

    async fn control(
        &self,
        request: Request<tonic::Streaming<RtcControlClientMessage>>,
    ) -> Result<Response<Self::ControlStream>, Status> {
        self.log.note("Control", &request);
        super::streams::control(self.log.clone(), request.into_inner())
    }
}

fn floats(samples: &[f32]) -> Vec<u8> {
    samples
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect()
}

fn encoded(request: &SynthesizeRequest) -> Vec<Result<AudioChunk, Status>> {
    let first = AudioChunk {
        audio: vec![255, 0],
        sample_rate: 24_000,
        format: request.format,
        is_final: false,
    };
    let last = AudioChunk {
        audio: vec![2],
        is_final: true,
        ..first.clone()
    };
    match request.input.as_str() {
        PCM_ECHO => vec![
            Ok(AudioChunk { format: 0, ..first }),
            Ok(AudioChunk { format: 0, ..last }),
        ],
        UNKNOWN_FINAL => vec![Ok(first), Ok(AudioChunk { format: 99, ..last })],
        EXTRA_CHUNK => vec![Ok(first), Ok(last.clone()), Ok(last)],
        MISSING_FINAL => vec![Ok(first)],
        LATE_STATUS => vec![Ok(first), Ok(last), Err(Status::unavailable("interrupted"))],
        _ => vec![Ok(first), Ok(last)],
    }
}
