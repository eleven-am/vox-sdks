//! Checks of audio parameters the caller supplies, so a bad value fails before anything is sent.

use crate::error::{Error, Result};

pub(crate) fn pcm_rate_on_wire(sample_rate: Option<u32>) -> Result<u32> {
    match sample_rate {
        None => Ok(0),
        Some(0) => Err(Error::InvalidArgument(
            "an explicit sample rate must be above zero; pass None to use the configured rate"
                .to_owned(),
        )),
        Some(rate) => Ok(rate),
    }
}
