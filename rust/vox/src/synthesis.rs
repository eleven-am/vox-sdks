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
        let stream = self
            .open_synthesis(text, options, proto::SpeechFormat::Pcm)
            .await?;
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

/// Compressed speech containers supported by Vox.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncodedFormat {
    /// MPEG audio.
    Mp3,
    /// Opus packets in an Ogg container.
    Opus,
}

impl From<EncodedFormat> for proto::SpeechFormat {
    fn from(value: EncodedFormat) -> Self {
        match value {
            EncodedFormat::Mp3 => Self::Mp3,
            EncodedFormat::Opus => Self::Opus,
        }
    }
}

/// A fragment of a single encoded file. Frames can span chunks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedChunk {
    /// Encoded bytes in their original order.
    pub data: Vec<u8>,
    /// Decoder sample rate in hertz.
    pub sample_rate: u32,
    /// True only after a successful RPC end.
    pub is_final: bool,
}

/// A stream of MP3 or Ogg Opus bytes.
pub type EncodedStream = BoxStream<'static, Result<EncodedChunk>>;

impl Client {
    async fn open_synthesis(
        &self,
        text: &str,
        options: SynthesizeOptions,
        format: proto::SpeechFormat,
    ) -> Result<tonic::Streaming<proto::AudioChunk>> {
        let request = self
            .request(synthesize_request(text, options, format))
            .await?;
        Ok(SynthesisServiceClient::new(self.channel())
            .synthesize(request)
            .await?
            .into_inner())
    }

    /// Synthesizes `text` as a stream of MP3 or Ogg Opus bytes.
    ///
    /// Opening the call can fail with token or RPC errors. Stream items fail with
    /// [`Error::Rpc`] if Vox aborts, even after audio, or [`Error::Protocol`] for a
    /// mismatched format, negative sample rate or invalid ending. The stream ends
    /// after its first failure and only yields the final chunk after successful trailers.
    pub async fn synthesize_encoded(
        &self,
        text: &str,
        format: EncodedFormat,
        options: SynthesizeOptions,
    ) -> Result<EncodedStream> {
        let expected = proto::SpeechFormat::from(format);
        let stream = self.open_synthesis(text, options, expected).await?;
        Ok(
            futures_util::stream::try_unfold(Some(stream), move |state| async move {
                let Some(mut stream) = state else {
                    return Ok(None);
                };
                let chunk = read_encoded(&mut stream, expected).await?;
                let next = (!chunk.is_final).then_some(stream);
                Ok(Some((chunk, next)))
            })
            .boxed(),
        )
    }

    /// Synthesizes `text` and collects a complete encoded file.
    ///
    /// Fails like [`Client::synthesize_encoded`] without returning partial bytes.
    pub async fn synthesize_file(
        &self,
        text: &str,
        format: EncodedFormat,
        options: SynthesizeOptions,
    ) -> Result<Vec<u8>> {
        let mut stream = self.synthesize_encoded(text, format, options).await?;
        let mut file = Vec::new();
        while let Some(chunk) = stream.try_next().await? {
            file.extend(chunk.data);
        }
        Ok(file)
    }
}

async fn read_encoded(
    stream: &mut tonic::Streaming<proto::AudioChunk>,
    expected: proto::SpeechFormat,
) -> Result<EncodedChunk> {
    let chunk = stream
        .message()
        .await
        .map_err(Error::from_stream)?
        .ok_or_else(|| Error::Protocol("Vox sent no final audio chunk".to_owned()))?;
    if chunk.format != expected as i32 {
        return Err(Error::Protocol(format!(
            "Vox sent speech format {}, expected {}",
            chunk.format, expected as i32
        )));
    }
    if chunk.is_final {
        confirm_end(stream).await?;
    }
    Ok(EncodedChunk {
        data: chunk.audio,
        sample_rate: sample_rate(chunk.sample_rate)?,
        is_final: chunk.is_final,
    })
}

async fn confirm_end(stream: &mut tonic::Streaming<proto::AudioChunk>) -> Result<()> {
    match stream.message().await.map_err(Error::from_stream)? {
        None => Ok(()),
        Some(_) => Err(Error::Protocol(
            "Vox sent audio after the final chunk".to_owned(),
        )),
    }
}

fn synthesize_request(
    text: &str,
    options: SynthesizeOptions,
    format: proto::SpeechFormat,
) -> proto::SynthesizeRequest {
    proto::SynthesizeRequest {
        model: options.model.unwrap_or_default(),
        format: format as i32,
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

fn sample_rate(rate: i32) -> Result<u32> {
    u32::try_from(rate).map_err(|_| Error::Protocol(format!("negative sample rate {rate}")))
}

fn chunk_from(chunk: proto::AudioChunk) -> Result<AudioChunk> {
    let sample_rate = sample_rate(chunk.sample_rate)?;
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
