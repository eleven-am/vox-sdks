//! Speech synthesis through `SynthesisService.Synthesize`.

use crate::client::Client;
use crate::error::{Error, Result};
use crate::json::{JsonObject, to_struct};
use crate::proto;
use crate::proto::synthesis_service_client::SynthesisServiceClient;
use futures_util::stream::BoxStream;
use futures_util::{StreamExt, TryStreamExt};

/// Stream of audio chunks; it ends when synthesis is complete.
pub type AudioStream = BoxStream<'static, Result<AudioChunk>>;

/// Settings for [`Client::synthesize`]; every field defaults to Vox's own default.
#[derive(Debug, Clone, Default)]
pub struct SynthesizeOptions {
    /// Speech model name.
    pub model: Option<String>,
    /// Voice id from [`Client::list_voices`].
    pub voice: Option<String>,
    /// Language code such as `en`.
    pub language: Option<String>,
    /// Speaking-rate multiplier.
    pub speed: Option<f32>,
    /// Model-specific parameters.
    pub params: Option<JsonObject>,
}

/// One piece of synthesized audio.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioChunk {
    /// 16-bit little-endian mono PCM.
    pub pcm16: Vec<u8>,
    /// Sample rate of `pcm16` in hertz.
    pub sample_rate: u32,
    /// True on the last chunk of the synthesis.
    pub is_final: bool,
}

/// All audio of one synthesis in a single buffer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SynthesizedAudio {
    /// 16-bit little-endian mono PCM.
    pub pcm16: Vec<u8>,
    /// Sample rate of `pcm16` in hertz.
    pub sample_rate: u32,
}

impl Client {
    /// Synthesizes `text` and returns the audio as it is produced.
    ///
    /// Fails with the token and RPC errors of any call. Stream items fail with [`Error::Rpc`] if
    /// Vox aborts the synthesis and with [`Error::Protocol`] when a chunk has a negative sample rate.
    pub async fn synthesize(&self, text: &str, options: SynthesizeOptions) -> Result<AudioStream> {
        let request = self.request(synthesize_request(text, options)).await?;
        let stream = SynthesisServiceClient::new(self.channel())
            .synthesize(request)
            .await?
            .into_inner();
        Ok(stream
            .map(|chunk| chunk.map_err(Error::from).and_then(chunk_from))
            .boxed())
    }

    /// Synthesizes `text` and collects every chunk into one buffer.
    ///
    /// Fails like [`Client::synthesize`], and with [`Error::Protocol`] when Vox sends no audio or
    /// changes the sample rate between chunks.
    pub async fn synthesize_all(
        &self,
        text: &str,
        options: SynthesizeOptions,
    ) -> Result<SynthesizedAudio> {
        let chunks: Vec<AudioChunk> = self.synthesize(text, options).await?.try_collect().await?;
        let first = chunks
            .first()
            .ok_or_else(|| Error::Protocol("Vox sent no audio".to_owned()))?;
        let sample_rate = first.sample_rate;
        if let Some(other) = chunks.iter().find(|chunk| chunk.sample_rate != sample_rate) {
            return Err(Error::Protocol(format!(
                "sample rate changed from {sample_rate} to {} mid-synthesis",
                other.sample_rate
            )));
        }
        let pcm16 = chunks.into_iter().flat_map(|chunk| chunk.pcm16).collect();
        Ok(SynthesizedAudio { pcm16, sample_rate })
    }
}

fn synthesize_request(text: &str, options: SynthesizeOptions) -> proto::SynthesizeRequest {
    proto::SynthesizeRequest {
        model: options.model.unwrap_or_default(),
        input: text.to_owned(),
        voice: options.voice.unwrap_or_default(),
        speed: options.speed.unwrap_or_default(),
        language: options.language.unwrap_or_default(),
        params: options.params.as_ref().map(to_struct),
    }
}

fn chunk_from(chunk: proto::AudioChunk) -> Result<AudioChunk> {
    let sample_rate = u32::try_from(chunk.sample_rate)
        .map_err(|_| Error::Protocol(format!("negative sample rate {}", chunk.sample_rate)))?;
    Ok(AudioChunk {
        pcm16: chunk.audio,
        sample_rate,
        is_final: chunk.is_final,
    })
}
