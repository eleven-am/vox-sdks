//! The fake's bidirectional streams: Converse, Control and StreamTranscribe.

use super::proto::*;
use super::reaction::{Command, HOLD_OPEN_VOICE, Reaction, react, transcript_for_audio};
use super::{FakeVox, Log, MALFORMED_SESSION_ID, REFUSED_SESSION_ID, SESSION_ID, Scenario};
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::{Stream, StreamExt};
use tonic::{Request, Response, Status, Streaming};

pub const DUPLICATE_READY_MODEL: &str = "duplicate-ready";
const EXPIRE_EVENT: &str = "expire-session";
const EXPIRY_END_DELAY: std::time::Duration = std::time::Duration::from_millis(300);
const SLOW_ANSWER_VOICE: &str = "slow-answer";
const SLOW_ANSWER_DELAY: std::time::Duration = std::time::Duration::from_millis(400);

type Outgoing<T> = Pin<Box<dyn Stream<Item = Result<T, Status>> + Send>>;
pub type ControlStream = Outgoing<RtcControlServerMessage>;

fn pipe<T: Send + 'static>() -> (mpsc::Sender<Result<T, Status>>, Outgoing<T>) {
    let (sender, receiver) = mpsc::channel(32);
    (sender, Box::pin(ReceiverStream::new(receiver)))
}

#[tonic::async_trait]
impl conversation_service_server::ConversationService for FakeVox {
    type ConverseStream = Outgoing<ConverseServerMessage>;

    async fn converse(
        &self,
        request: Request<Streaming<ConverseClientMessage>>,
    ) -> Result<Response<Self::ConverseStream>, Status> {
        self.log.note("Converse", &request);
        let mut inbound = request.into_inner();
        let (sender, outgoing) = pipe();
        let log = self.log.clone();
        tokio::spawn(async move {
            let mut hold_open = false;
            while let Some(Ok(message)) = inbound.next().await {
                log.record_control(format!("converse:{message:?}"));
                hold_open |= asks_to_hold_open(&message);
                let Some(reaction) = converse_reaction(message) else {
                    continue;
                };
                if !deliver(&sender, reaction).await {
                    return;
                }
            }
            if hold_open {
                std::future::pending::<()>().await;
            }
        });
        Ok(Response::new(outgoing))
    }
}

fn asks_to_hold_open(message: &ConverseClientMessage) -> bool {
    matches!(
        &message.msg,
        Some(converse_client_message::Msg::SessionUpdate(update)) if update.voice == HOLD_OPEN_VOICE
    )
}

fn converse_reaction(message: ConverseClientMessage) -> Option<Reaction> {
    use converse_client_message::Msg;
    let command = match message.msg? {
        Msg::SessionUpdate(update) => Command::SessionUpdate(update),
        Msg::ResponseStart(start) => Command::Start(start),
        Msg::ResponseDelta(delta) => Command::Delta(delta),
        Msg::ResponseCommit(commit) => Command::Commit(commit),
        Msg::ResponseCancel(cancel) => Command::Cancel(cancel),
        Msg::AudioAppend(audio) => {
            return Some(Reaction {
                messages: vec![transcript_for_audio(audio.pcm16.len(), audio.sample_rate)],
                end: false,
            });
        }
        Msg::ResponseReplaceText(_) => return None,
    };
    Some(react(command))
}

async fn deliver<T: From<ConverseServerMessage> + Send + 'static>(
    sender: &mpsc::Sender<Result<T, Status>>,
    reaction: Reaction,
) -> bool {
    for message in reaction.messages {
        if sender.send(Ok(message.into())).await.is_err() {
            return false;
        }
    }
    !reaction.end
}

impl From<ConverseServerMessage> for RtcControlServerMessage {
    fn from(message: ConverseServerMessage) -> Self {
        Self {
            msg: Some(rtc_control_server_message::Msg::Conversation(message)),
        }
    }
}

pub fn control(
    log: Arc<Log>,
    inbound: Streaming<RtcControlClientMessage>,
) -> Result<Response<ControlStream>, Status> {
    let (sender, outgoing) = pipe();
    tokio::spawn(serve_attachment(log, sender, inbound));
    Ok(Response::new(outgoing))
}

async fn serve_attachment(
    log: Arc<Log>,
    sender: mpsc::Sender<Result<RtcControlServerMessage, Status>>,
    mut inbound: Streaming<RtcControlClientMessage>,
) {
    let Some(Ok(first)) = inbound.next().await else {
        return;
    };
    let Some(rtc_control_client_message::Msg::Attach(attach)) = first.msg else {
        return;
    };
    if let Some(refusal) = refuse_attachment(&attach.session_id) {
        drop(sender.send(refusal).await);
        return;
    }
    log.record_control(format!("attach:{}", attach.session_id));
    let attached = RtcSessionAttached {
        session_id: attach.session_id,
        provider: "fake".to_owned(),
    };
    let first = RtcControlServerMessage {
        msg: Some(rtc_control_server_message::Msg::Attached(attached)),
    };
    if sender.send(Ok(first)).await.is_err() {
        return;
    }
    match log.scenario() {
        Scenario::AfterAttachAtOnce => {
            expire(&sender, std::time::Duration::ZERO).await;
        }
        Scenario::FloodAfterAttach => flood_then_hold_open(&sender).await,
        _ => serve_commands(&log, &sender, inbound).await,
    }
}

fn refuse_attachment(session_id: &str) -> Option<Result<RtcControlServerMessage, Status>> {
    match session_id {
        MALFORMED_SESSION_ID => Some(Ok(RtcControlServerMessage {
            msg: Some(rtc_control_server_message::Msg::Answer(
                RtcControlAnswer::default(),
            )),
        })),
        REFUSED_SESSION_ID => {
            let refusal = RtcSignalingError {
                code: "command_failed".to_owned(),
                message: "session is full".to_owned(),
                recoverable: false,
                ..Default::default()
            };
            Some(Ok(RtcControlServerMessage {
                msg: Some(rtc_control_server_message::Msg::Error(refusal)),
            }))
        }
        SESSION_ID => None,
        _ => Some(Err(Status::permission_denied(
            "only the creator may attach",
        ))),
    }
}

async fn serve_commands(
    log: &Log,
    sender: &mpsc::Sender<Result<RtcControlServerMessage, Status>>,
    mut inbound: Streaming<RtcControlClientMessage>,
) {
    while let Some(Ok(message)) = inbound.next().await {
        if !serve_control(log, sender, message).await {
            return;
        }
    }
}

const FLOOD_EVENTS: usize = 10_000;
const FLOOD_HOLD: std::time::Duration = std::time::Duration::from_secs(10);

async fn flood_then_hold_open(sender: &mpsc::Sender<Result<RtcControlServerMessage, Status>>) {
    for _ in 0..FLOOD_EVENTS {
        let event = RtcControlServerMessage::from(transcript_for_audio(0, 16_000));
        if sender.send(Ok(event)).await.is_err() {
            return;
        }
    }
    tokio::time::sleep(FLOOD_HOLD).await;
}

async fn expire(
    sender: &mpsc::Sender<Result<RtcControlServerMessage, Status>>,
    end_delay: std::time::Duration,
) -> bool {
    let closed = RtcControlClosed {
        session_id: SESSION_ID.to_owned(),
        reason: "expired".to_owned(),
    };
    let message = RtcControlServerMessage {
        msg: Some(rtc_control_server_message::Msg::Closed(closed)),
    };
    drop(sender.send(Ok(message)).await);
    tokio::time::sleep(end_delay).await;
    false
}

async fn serve_control(
    log: &Log,
    sender: &mpsc::Sender<Result<RtcControlServerMessage, Status>>,
    message: RtcControlClientMessage,
) -> bool {
    use rtc_control_client_message::Msg;
    let Some(msg) = message.msg else { return true };
    if matches!(msg, Msg::SessionUpdate(_)) {
        match log.scenario() {
            Scenario::OnUpdate(end_delay) => return expire(sender, end_delay).await,
            Scenario::UnavailableOnUpdate => {
                drop(sender.send(Err(Status::unavailable("upstream test"))).await);
                return false;
            }
            Scenario::Never | Scenario::AfterAttachAtOnce | Scenario::FloodAfterAttach => {}
        }
    }
    let command = match msg {
        Msg::SessionUpdate(update) => {
            if update.voice == SLOW_ANSWER_VOICE {
                tokio::time::sleep(SLOW_ANSWER_DELAY).await;
            }
            Command::SessionUpdate(update)
        }
        Msg::ResponseStart(start) => Command::Start(start),
        Msg::ResponseDelta(delta) => Command::Delta(delta),
        Msg::ResponseCommit(commit) => Command::Commit(commit),
        Msg::ResponseCancel(cancel) => Command::Cancel(cancel),
        other => return serve_signaling(log, sender, other).await,
    };
    deliver(sender, react(command)).await
}

async fn serve_signaling(
    log: &Log,
    sender: &mpsc::Sender<Result<RtcControlServerMessage, Status>>,
    msg: rtc_control_client_message::Msg,
) -> bool {
    use rtc_control_client_message::Msg;
    use rtc_control_server_message::Msg as Reply;
    let mut expiring = false;
    let replies = match msg {
        Msg::Offer(offer) => {
            let sdp = offer
                .offer
                .map(|description| description.sdp)
                .unwrap_or_default();
            log.record_control(format!(
                "offer:{sdp}:restart={}:generation={:?}",
                offer.restart, offer.generation
            ));
            vec![
                Reply::Answer(RtcControlAnswer {
                    session_id: SESSION_ID.to_owned(),
                    answer: Some(RtcSessionDescription {
                        r#type: "answer".to_owned(),
                        sdp: format!("answer-to-{sdp}"),
                    }),
                    generation: offer.generation,
                }),
                Reply::Candidate(RtcIceCandidate {
                    candidate: "candidate:vox 1 udp 1 10.0.0.1 9 typ host".to_owned(),
                    sdp_mid: Some("0".to_owned()),
                    sdp_m_line_index: Some(0),
                    username_fragment: None,
                    generation: offer.generation,
                }),
                Reply::CandidatesComplete(RtcIceCandidatesComplete {
                    generation: offer.generation,
                }),
            ]
        }
        Msg::Candidate(candidate) => {
            log.record_control(format!(
                "candidate:{}:generation={:?}",
                candidate.candidate, candidate.generation
            ));
            vec![]
        }
        Msg::CandidatesComplete(complete) => {
            log.record_control(format!(
                "candidates_complete:generation={:?}",
                complete.generation
            ));
            vec![]
        }
        Msg::ClientEvent(event) if event.event == EXPIRE_EVENT => {
            log.record_control(format!("client_event:{}", event.event));
            expiring = true;
            vec![Reply::Closed(RtcControlClosed {
                session_id: SESSION_ID.to_owned(),
                reason: "expired".to_owned(),
            })]
        }
        Msg::ClientEvent(event) => {
            log.record_control(format!(
                "client_event:{}:{}",
                event.event, event.payload_json
            ));
            vec![Reply::BrowserEvent(event)]
        }
        Msg::Close(close) => {
            log.record_control(format!("close:{}", close.reason));
            vec![Reply::Closed(RtcControlClosed {
                session_id: SESSION_ID.to_owned(),
                reason: close.reason,
            })]
        }
        _ => vec![],
    };
    let closing = replies
        .iter()
        .any(|reply| matches!(reply, Reply::Closed(_)));
    for reply in replies {
        if sender
            .send(Ok(RtcControlServerMessage { msg: Some(reply) }))
            .await
            .is_err()
        {
            return false;
        }
    }
    if expiring {
        tokio::time::sleep(EXPIRY_END_DELAY).await;
    }
    !closing
}

#[tonic::async_trait]
impl streaming_service_server::StreamingService for FakeVox {
    type StreamTranscribeStream = Outgoing<StreamOutput>;

    async fn stream_transcribe(
        &self,
        request: Request<Streaming<StreamInput>>,
    ) -> Result<Response<Self::StreamTranscribeStream>, Status> {
        self.log.note("StreamTranscribe", &request);
        let mut inbound = request.into_inner();
        let (sender, outgoing) = pipe();
        let log = self.log.clone();
        tokio::spawn(async move {
            let mut heard = 0usize;
            while let Some(Ok(message)) = inbound.next().await {
                log.record_control(format!("stream:{message:?}"));
                if is_hangup(&message) {
                    return;
                }
                let Some(outputs) = transcribe_step(message, &mut heard) else {
                    continue;
                };
                for output in outputs {
                    if sender.send(Ok(output)).await.is_err() {
                        return;
                    }
                }
            }
        });
        Ok(Response::new(outgoing))
    }
}

fn transcribe_step(message: StreamInput, heard: &mut usize) -> Option<Vec<StreamOutput>> {
    use stream_input::Msg;
    use stream_output::Msg as Out;
    let out = |msg| StreamOutput { msg: Some(msg) };
    match message.msg? {
        Msg::Config(config) if config.model == DUPLICATE_READY_MODEL => Some(vec![
            out(Out::Ready(StreamReady {})),
            out(Out::Ready(StreamReady {})),
            out(Out::SpeechStarted(StreamSpeechStarted { timestamp_ms: 10 })),
        ]),
        Msg::Config(config) => {
            *heard = config.sample_rate as usize;
            Some(vec![out(Out::Ready(StreamReady {}))])
        }
        Msg::Audio(frame) => Some(vec![
            out(Out::SpeechStarted(StreamSpeechStarted { timestamp_ms: 10 })),
            out(Out::Transcript(StreamTranscriptResult {
                text: format!("partial {} at {}", frame.pcm16.len(), frame.sample_rate),
                is_partial: true,
                start_ms: 10,
                end_ms: 20,
                ..Default::default()
            })),
        ]),
        Msg::EndOfStream(_) => Some(vec![
            out(Out::SpeechStopped(StreamSpeechStopped { timestamp_ms: 30 })),
            out(Out::Transcript(StreamTranscriptResult {
                text: format!("final rate {heard}"),
                is_partial: false,
                start_ms: 10,
                end_ms: 30,
                model: "parakeet".to_owned(),
                eou_probability: Some(0.9),
                speech_context: Some(super::services::speech_context("complete")),
                ..Default::default()
            })),
        ]),
        Msg::OpusFrame(_) | Msg::EncodedAudio(_) => None,
    }
}

fn is_hangup(message: &StreamInput) -> bool {
    matches!(&message.msg, Some(stream_input::Msg::EncodedAudio(frame)) if frame.format == "hangup")
}
