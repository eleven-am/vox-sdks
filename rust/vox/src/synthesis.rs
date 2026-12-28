//! Speech synthesis through `SynthesisService.Synthesize`.

use crate::client::Client;
use crate::error::{Error, Result};
use crate::json::{JsonObject, to_struct};
use crate::proto;
use crate::proto::synthesis_service_client::SynthesisServiceClient;
use crate::terminal::ending_at_first_failure;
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

/// One piece of synthesized audio, converted from Vox's float32 samples.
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
    /// Vox aborts the synthesis and with [`Error::Protocol`] when a chunk has a negative sample
    /// rate, a length that is not whole 32-bit floats or a non-finite sample. The stream ends
    /// after its first failure.
    pub async fn synthesize(&self, text: &str, options: SynthesizeOptions) -> Result<AudioStream> {
        let request = self.request(synthesize_request(text, options)).await?;
        let stream = SynthesisServiceClient::new(self.channel())
            .synthesize(request)
            .await?
            .into_inner();
        let chunks = stream
            .map(|chunk| chunk.map_err(Error::from_stream).and_then(chunk_from))
            .boxed();
        Ok(ending_at_first_failure(chunks))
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

const BYTES_PER_FLOAT_SAMPLE: usize = 4;
const PCM16_SCALE: f64 = 32767.0;

fn float32_to_pcm16(audio: &[u8]) -> Result<Vec<u8>> {
    if !audio.len().is_multiple_of(BYTES_PER_FLOAT_SAMPLE) {
        return Err(Error::Protocol(format!(
            "audio chunk of {} bytes is not a whole number of float32 samples",
            audio.len()
        )));
    }
    let (samples, _) = audio.as_chunks::<BYTES_PER_FLOAT_SAMPLE>();
    let mut pcm16 = Vec::with_capacity(samples.len() * 2);
    for bytes in samples {
        let sample = f32::from_le_bytes(*bytes);
        if !sample.is_finite() {
            return Err(Error::Protocol(format!(
                "Vox sent a non-finite audio sample {sample}"
            )));
        }
        let scaled = f64::from(sample.clamp(-1.0, 1.0)) * PCM16_SCALE;
        pcm16.extend_from_slice(&(scaled.round() as i16).to_le_bytes());
    }
    Ok(pcm16)
}

fn chunk_from(chunk: proto::AudioChunk) -> Result<AudioChunk> {
    let sample_rate = u32::try_from(chunk.sample_rate)
        .map_err(|_| Error::Protocol(format!("negative sample rate {}", chunk.sample_rate)))?;
    Ok(AudioChunk {
        pcm16: float32_to_pcm16(&chunk.audio)?,
        sample_rate,
        is_final: chunk.is_final,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn floats(samples: &[f32]) -> Vec<u8> {
        samples
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect()
    }

    fn samples(pcm16: &[u8]) -> Vec<i16> {
        pcm16
            .chunks(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect()
    }

    #[test]
    fn the_specified_vector_converts_exactly() {
        let pcm = float32_to_pcm16(&floats(&[-2.0, -0.5, 0.0, 0.5, 2.0])).unwrap();
        assert_eq!(
            samples(&pcm),
            [-32767, -16384, 0, 16384, 32767],
            "input [-2, -0.5, 0, 0.5, 2]"
        );
    }

    #[test]
    fn samples_are_clamped_to_the_pcm16_range() {
        let pcm = float32_to_pcm16(&floats(&[2.0, -2.0, 1.0, -1.0, 0.0])).unwrap();
        assert_eq!(
            samples(&pcm),
            [32767, -32767, 32767, -32767, 0],
            "input [2,-2,1,-1,0]"
        );
    }

    #[test]
    fn samples_round_half_away_from_zero() {
        let pcm = float32_to_pcm16(&floats(&[0.5, -0.5, 0.25])).unwrap();
        assert_eq!(
            samples(&pcm),
            [16384, -16384, 8192],
            "input [0.5, -0.5, 0.25]"
        );
    }

    #[test]
    fn scaling_is_done_in_double_precision() {
        let pcm = float32_to_pcm16(&floats(&[-0.758_217_1, 0.836_527_6])).unwrap();
        assert_eq!(
            samples(&pcm),
            [-24844, 27410],
            "input [-0.7582170963287354, 0.8365275859832764]"
        );
    }

    #[test]
    fn non_finite_samples_are_a_protocol_error() {
        for sample in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let error = float32_to_pcm16(&floats(&[sample])).unwrap_err();
            assert!(
                matches!(error, Error::Protocol(_)),
                "input {sample}: got {error:?}, want Protocol"
            );
        }
    }

    #[test]
    fn lengths_that_are_not_whole_samples_are_protocol_errors() {
        for length in [1, 2, 3, 5] {
            let error = float32_to_pcm16(&vec![0; length]).unwrap_err();
            assert!(
                matches!(error, Error::Protocol(_)),
                "input {length} bytes: got {error:?}"
            );
        }
    }
}
