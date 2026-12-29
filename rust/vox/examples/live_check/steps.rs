//! The ordered steps of the live check.

use crate::{pcm, wav};
use eleven_vox::{
    Client, CreateVoiceOptions, StreamConfig, SynthesizeOptions, SynthesizedAudio,
    TranscribeOptions, TranscriptionEvent,
};
use futures_util::StreamExt;
use std::future::Future;
use std::time::Duration;

const ID3_TAG: &[u8] = b"ID3";
const SYNC_BYTE: u8 = 0xff;
const SYNC_MASK: u8 = 0xe0;
const PHRASE: &str = "This is a Vox SDK check.";
const EXPECTED_WORD: &str = "check";
const CHUNK_MS: u32 = 100;
const EVENT_PATIENCE: Duration = Duration::from_secs(60);

type Outcome = Result<String, Box<dyn std::error::Error>>;

pub async fn run_all(client: &Client) -> usize {
    let mut failures = 0;
    failures += report("health", health(client)).await;
    failures += report("list models", list_models(client)).await;
    failures += report("mp3", mp3(client)).await;
    let audio = synthesize(client).await;
    failures += usize::from(audio.is_err());
    let audio = audio.ok();
    failures += needs_audio("transcribe", audio.as_ref(), |audio| {
        transcribe(client, audio)
    })
    .await;
    failures += needs_audio("stream transcription", audio.as_ref(), |audio| {
        stream(client, audio)
    })
    .await;
    failures += needs_audio("pcm call", audio.as_ref(), |audio| {
        crate::pcm::run(client, audio)
    })
    .await;
    failures += report("rtc session", rtc_session(client)).await;
    failures += report("list voices", list_voices(client)).await;
    if std::env::var("VOX_LIVE_ADMIN").as_deref() == Ok("1") {
        failures += needs_audio("create and delete voice", audio.as_ref(), |audio| {
            voice_lifecycle(client, audio)
        })
        .await;
    }
    failures
}

async fn mp3(client: &Client) -> Outcome {
    let bytes = client
        .synthesize_file(
            PHRASE,
            eleven_vox::EncodedFormat::Mp3,
            SynthesizeOptions::default(),
        )
        .await?;
    if !bytes.starts_with(ID3_TAG)
        && !matches!(bytes.as_slice(), [SYNC_BYTE, SYNC_MASK..=SYNC_BYTE, ..])
    {
        return Err("missing MP3 header".into());
    }
    Ok(format!("{} bytes", bytes.len()))
}

async fn synthesize(client: &Client) -> Result<SynthesizedAudio, ()> {
    match client
        .synthesize_all(PHRASE, SynthesizeOptions::default())
        .await
    {
        Ok(audio) => {
            println!(
                "PASS synthesize: {} bytes at {} Hz",
                audio.pcm16.len(),
                audio.sample_rate
            );
            Ok(audio)
        }
        Err(error) => {
            println!("FAIL synthesize: {error}");
            Err(())
        }
    }
}

async fn needs_audio<'a, Step, Pending>(
    name: &str,
    audio: Option<&'a SynthesizedAudio>,
    step: Step,
) -> usize
where
    Step: FnOnce(&'a SynthesizedAudio) -> Pending,
    Pending: Future<Output = Outcome>,
{
    match audio {
        Some(audio) => report(name, step(audio)).await,
        None => report(name, async { Err("no synthesized audio".into()) }).await,
    }
}

async fn report(name: &str, step: impl Future<Output = Outcome>) -> usize {
    match step.await {
        Ok(detail) => {
            println!("PASS {name}: {detail}");
            0
        }
        Err(reason) => {
            println!("FAIL {name}: {reason}");
            1
        }
    }
}

async fn health(client: &Client) -> Outcome {
    let health = client.health().await?;
    Ok(format!("status {}", health.status))
}

async fn list_models(client: &Client) -> Outcome {
    let models = client.list_models().await?;
    if models.is_empty() {
        return Err("Vox lists no models".into());
    }
    Ok(format!("{} models", models.len()))
}

async fn transcribe(client: &Client, audio: &SynthesizedAudio) -> Outcome {
    let options = TranscribeOptions {
        format_hint: Some("wav".to_owned()),
        ..Default::default()
    };
    let wav = wav::wrap(&audio.pcm16, audio.sample_rate)?;
    let transcript = client.transcribe(wav, options).await?;
    if !transcript.text.to_lowercase().contains(EXPECTED_WORD) {
        return Err(format!("text {:?} lacks {EXPECTED_WORD:?}", transcript.text).into());
    }
    Ok(format!("{:?}", transcript.text))
}

async fn stream(client: &Client, audio: &SynthesizedAudio) -> Outcome {
    let config = StreamConfig {
        sample_rate: Some(audio.sample_rate),
        ..Default::default()
    };
    let (input, mut events) = client.stream_transcription(config).await?;
    for chunk in audio
        .pcm16
        .chunks(pcm::frame_bytes(audio.sample_rate, CHUNK_MS))
    {
        input
            .send_pcm(chunk.to_vec(), Some(audio.sample_rate))
            .await?;
    }
    input.finish().await?;
    while let Some(event) = tokio::time::timeout(EVENT_PATIENCE, events.next()).await? {
        if let TranscriptionEvent::Final(done) = event? {
            return Ok(format!("final {:?}", done.text));
        }
    }
    Err("the stream ended without a final transcript".into())
}

async fn rtc_session(client: &Client) -> Outcome {
    let bootstrap = client.create_rtc_session(Default::default()).await?;
    let call = client.attach_rtc(&bootstrap.session_id).await?;
    call.close("live check").await;
    Ok(format!(
        "session attached, {} ice servers",
        bootstrap.ice_servers.len()
    ))
}

async fn list_voices(client: &Client) -> Outcome {
    let voices = client.list_voices(None).await?;
    Ok(format!("{} voices", voices.len()))
}

async fn voice_lifecycle(client: &Client, audio: &SynthesizedAudio) -> Outcome {
    let name = format!("sdk-check-{}", uuid::Uuid::new_v4());
    let options = CreateVoiceOptions {
        format_hint: Some("wav".to_owned()),
        ..Default::default()
    };
    let wav = wav::wrap(&audio.pcm16, audio.sample_rate)?;
    let created = client.create_voice(&name, wav, options).await?;
    let deleted = client.delete_voice(&created.voice.id).await?;
    if !deleted {
        return Err(format!("voice {} was created but not deleted", created.voice.id).into());
    }
    Ok(format!("created and deleted {name}"))
}
