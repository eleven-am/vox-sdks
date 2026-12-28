//! The turn-taking policy Vox reports in effect.

use crate::proto;
use serde::Serialize;

/// Turn-taking settings in effect; a field is `None` when Vox applies its own default.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TurnPolicy {
    /// Whether the user can interrupt the assistant while it speaks.
    pub allow_interrupt_while_speaking: Option<bool>,
    /// Voice activity that counts as an interruption, in milliseconds.
    pub min_interrupt_duration_ms: Option<u32>,
    /// The longest wait for the end of a turn, in milliseconds.
    pub max_endpointing_delay_ms: Option<u32>,
    /// How long before an interruption is judged false, in milliseconds.
    pub false_interruption_timeout_ms: Option<u32>,
    /// Words that count as an interruption.
    pub min_interrupt_words: Option<u32>,
    /// Whether partial transcripts can interrupt.
    pub partial_interrupts: Option<bool>,
    /// Whether the end-of-turn delay adapts.
    pub dynamic_endpointing: Option<bool>,
    /// The shortest wait for the end of a turn, in milliseconds.
    pub min_endpointing_delay_ms: Option<u32>,
    /// Voice activity that interrupts a speaking assistant, in milliseconds.
    pub speaking_interrupt_min_duration_ms: Option<u32>,
    /// Words that interrupt a speaking assistant.
    pub speaking_interrupt_min_words: Option<u32>,
    /// Words that mark speech as an echo of the assistant.
    pub self_echo_min_words: Option<u32>,
    /// Overlap with the assistant's speech that marks an echo.
    pub self_echo_min_overlap: Option<f32>,
    /// Echo-cancellation warm-up, in milliseconds.
    pub aec_warmup_ms: Option<u32>,
    /// Cool-down after a backchannel ends, in milliseconds.
    pub backchannel_end_cooldown_ms: Option<u32>,
    /// Silence that ends voice activity, in milliseconds.
    pub vad_min_silence_ms: Option<u32>,
}

impl From<proto::ConversationTurnPolicy> for TurnPolicy {
    fn from(policy: proto::ConversationTurnPolicy) -> Self {
        Self {
            allow_interrupt_while_speaking: policy.allow_interrupt_while_speaking,
            min_interrupt_duration_ms: policy.min_interrupt_duration_ms,
            max_endpointing_delay_ms: policy.max_endpointing_delay_ms,
            false_interruption_timeout_ms: policy.false_interruption_timeout_ms,
            min_interrupt_words: policy.min_interrupt_words,
            partial_interrupts: policy.partial_interrupts,
            dynamic_endpointing: policy.dynamic_endpointing,
            min_endpointing_delay_ms: policy.min_endpointing_delay_ms,
            speaking_interrupt_min_duration_ms: policy.speaking_interrupt_min_duration_ms,
            speaking_interrupt_min_words: policy.speaking_interrupt_min_words,
            self_echo_min_words: policy.self_echo_min_words,
            self_echo_min_overlap: policy.self_echo_min_overlap,
            aec_warmup_ms: policy.aec_warmup_ms,
            backchannel_end_cooldown_ms: policy.backchannel_end_cooldown_ms,
            vad_min_silence_ms: policy.vad_min_silence_ms,
        }
    }
}
