//! The PCM call step: speak, fall silent, get the transcript, reply and wait for the response to finish.

use eleven_vox::{
    Client, Conversation, ConversationCommands, ConversationEvents, Event, ResponseStart,
    SessionConfig, StartOutcome, SynthesizedAudio,
};
use futures_util::StreamExt;
use std::time::Duration;
use tokio::time::{Instant, Interval};

pub const BYTES_PER_SAMPLE: u32 = 2;
const FRAME_MS: u32 = 20;
const RETRY_PAUSE: Duration = Duration::from_secs(1);
const SILENCE_MS: u32 = 1500;
const DEADLINE: Duration = Duration::from_secs(60);
const REPLY_ATTEMPTS: usize = 5;
const TRACE_LIMIT: usize = 40;

type Outcome = Result<String, Box<dyn std::error::Error>>;

struct Turn<'a> {
    call: &'a Conversation,
    events: ConversationEvents,
    pacer: Interval,
    silence: Vec<u8>,
    rate: u32,
    deadline: Instant,
    trace: Vec<String>,
}

impl Turn<'_> {
    async fn next(&mut self) -> Result<Event, Box<dyn std::error::Error>> {
        loop {
            tokio::select! {
                _ = self.pacer.tick() => {
                    self.call.send_audio(self.silence.clone(), Some(self.rate)).await?;
                }
                item = tokio::time::timeout_at(self.deadline, self.events.next()) => {
                    return self.arrived(item);
                }
            }
        }
    }

    fn arrived(
        &mut self,
        item: Result<Option<eleven_vox::Result<Event>>, tokio::time::error::Elapsed>,
    ) -> Result<Event, Box<dyn std::error::Error>> {
        match item {
            Ok(Some(Ok(event))) => {
                self.trace
                    .push(format!("{event:?}").chars().take(TRACE_LIMIT).collect());
                Ok(event)
            }
            Ok(Some(Err(error))) => Err(self.fail(&error.to_string())),
            Ok(None) => Err(self.fail("the call ended")),
            Err(_) => Err(self.fail("no event before the deadline")),
        }
    }

    fn fail(&self, reason: &str) -> Box<dyn std::error::Error> {
        format!("{reason}; events seen: {:?}", self.trace).into()
    }

    async fn until_transcript(&mut self) -> Result<String, Box<dyn std::error::Error>> {
        loop {
            if let Event::TranscriptDone(done) = self.next().await? {
                return Ok(done.transcript);
            }
        }
    }

    async fn until_state_change(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        loop {
            if matches!(self.next().await?, Event::StateChanged { .. }) {
                return Ok(());
            }
        }
    }

    async fn pause_before_retry(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        tokio::time::timeout(RETRY_PAUSE, self.until_state_change())
            .await
            .unwrap_or(Ok(()))
    }

    async fn until_response_done(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        loop {
            if matches!(self.next().await?, Event::ResponseDone { .. }) {
                return Ok(());
            }
        }
    }

    async fn reply(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        for _ in 0..REPLY_ATTEMPTS {
            match self
                .call
                .speak_text("Got it.", ResponseStart::default())
                .await?
            {
                StartOutcome::Accepted(_) => return Ok(()),
                StartOutcome::Rejected(rejected) if rejected.recoverable => {
                    self.pause_before_retry().await?;
                }
                StartOutcome::Rejected(rejected) => {
                    return Err(self.fail(&format!("reply refused: {}", rejected.message)));
                }
            }
        }
        Err(self.fail("reply refused after every attempt"))
    }
}

pub async fn run(client: &Client, audio: &SynthesizedAudio) -> Outcome {
    let config = SessionConfig {
        sample_rate: Some(audio.sample_rate),
        ..Default::default()
    };
    let mut call = client.converse(config).await?;
    let events = call.events().ok_or("event stream already taken")?;
    let frame = frame_bytes(audio.sample_rate, FRAME_MS);
    let mut pacer = tokio::time::interval(Duration::from_millis(u64::from(FRAME_MS)));
    for chunk in audio.pcm16.chunks(frame) {
        pacer.tick().await;
        call.send_audio(chunk.to_vec(), Some(audio.sample_rate))
            .await?;
    }
    for _ in 0..SILENCE_MS / FRAME_MS {
        pacer.tick().await;
        call.send_audio(vec![0; frame], Some(audio.sample_rate))
            .await?;
    }
    let mut turn = Turn {
        call: &call,
        events,
        pacer,
        silence: vec![0; frame],
        rate: audio.sample_rate,
        deadline: Instant::now() + DEADLINE,
        trace: Vec::new(),
    };
    let heard = turn.until_transcript().await?;
    turn.reply().await?;
    turn.until_response_done().await?;
    call.close().await;
    Ok(format!("heard {heard:?}, response done"))
}

pub fn frame_bytes(sample_rate: u32, milliseconds: u32) -> usize {
    (sample_rate * milliseconds / 1000 * BYTES_PER_SAMPLE) as usize
}
