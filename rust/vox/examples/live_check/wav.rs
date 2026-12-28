//! Minimal WAV wrapping for 16-bit mono PCM.

use crate::pcm::BYTES_PER_SAMPLE;

const HEADER_BYTES: u32 = 44;
const CHUNK_HEADER_BYTES: u32 = 8;
const FORMAT_CHUNK_BYTES: u32 = 16;
const FORMAT_PCM: u16 = 1;
const CHANNELS: u16 = 1;
const BITS_PER_SAMPLE: u16 = 16;

pub fn wrap(pcm16: &[u8], sample_rate: u32) -> Result<Vec<u8>, std::num::TryFromIntError> {
    let data_bytes = u32::try_from(pcm16.len())?;
    let mut wav = Vec::with_capacity(pcm16.len() + HEADER_BYTES as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(HEADER_BYTES - CHUNK_HEADER_BYTES + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&FORMAT_CHUNK_BYTES.to_le_bytes());
    wav.extend_from_slice(&FORMAT_PCM.to_le_bytes());
    wav.extend_from_slice(&CHANNELS.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * BYTES_PER_SAMPLE).to_le_bytes());
    wav.extend_from_slice(&(BYTES_PER_SAMPLE as u16).to_le_bytes());
    wav.extend_from_slice(&BITS_PER_SAMPLE.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    wav.extend_from_slice(pcm16);
    Ok(wav)
}
