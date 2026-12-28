//! Checks of audio parameters the caller supplies, so a bad value fails before anything is sent.
//!
//! The limits are Vox's own: mono PCM from 8 to 48 kHz, and Opus packets of 1 to 1,275 bytes at
//! 8, 12, 16, 24 or 48 kHz with one or two channels. In a configuration, and for Opus rate and
//! channels, zero means Vox's default; a PCM frame's explicit rate must be in range.

use crate::error::{Error, Result};
use std::ops::RangeInclusive;

const PCM_RATES: RangeInclusive<u32> = 8_000..=48_000;
const DEFAULT_SESSION_RATE: u32 = 16_000;
const MAX_PCM_PACKET_DENOMINATOR: usize = 5;
const OPUS_RATES: [u32; 5] = [8_000, 12_000, 16_000, 24_000, 48_000];
const OPUS_CHANNELS: [u32; 2] = [1, 2];
const OPUS_MAX_PACKET_BYTES: usize = 1_275;

pub(crate) fn pcm_rate_on_wire(sample_rate: Option<u32>) -> Result<u32> {
    match sample_rate {
        None => Ok(0),
        Some(rate) if PCM_RATES.contains(&rate) => Ok(rate),
        Some(rate) => Err(Error::InvalidArgument(format!(
            "sample rate {rate} is outside {}-{} Hz; pass None to use the configured rate",
            PCM_RATES.start(),
            PCM_RATES.end()
        ))),
    }
}

pub(crate) fn pcm_packet_on_wire(
    pcm16: &[u8],
    explicit_rate: Option<u32>,
    session_rate: u32,
) -> Result<u32> {
    let wire_rate = pcm_rate_on_wire(explicit_rate)?;
    let session_rate = if session_rate == 0 {
        DEFAULT_SESSION_RATE
    } else {
        session_rate
    };
    if wire_rate != 0 && wire_rate != session_rate {
        return Err(Error::InvalidArgument(format!(
            "PCM at {wire_rate} Hz on a call configured for {session_rate} Hz"
        )));
    }
    let max_bytes = session_rate as usize * 2 / MAX_PCM_PACKET_DENOMINATOR;
    if pcm16.is_empty() || !pcm16.len().is_multiple_of(2) || pcm16.len() > max_bytes {
        return Err(Error::InvalidArgument(format!(
            "expected whole 16-bit samples, between 2 and {max_bytes} bytes (200 ms), got {} bytes",
            pcm16.len()
        )));
    }
    Ok(wire_rate)
}

pub(crate) fn check_config_rate(sample_rate: Option<u32>) -> Result<()> {
    match sample_rate {
        None | Some(0) => Ok(()),
        Some(rate) => pcm_rate_on_wire(Some(rate)).map(drop),
    }
}

pub(crate) fn check_opus(packet_bytes: usize, sample_rate: u32, channels: u32) -> Result<()> {
    let rate_ok = sample_rate == 0 || OPUS_RATES.contains(&sample_rate);
    let channels_ok = channels == 0 || OPUS_CHANNELS.contains(&channels);
    if packet_bytes == 0 || packet_bytes > OPUS_MAX_PACKET_BYTES || !rate_ok || !channels_ok {
        return Err(Error::InvalidArgument(format!(
            "an Opus packet of {packet_bytes} bytes at {sample_rate} Hz with {channels} channels is not accepted; packets are 1-{OPUS_MAX_PACKET_BYTES} bytes at 8, 12, 16, 24 or 48 kHz, mono or stereo"
        )));
    }
    Ok(())
}
