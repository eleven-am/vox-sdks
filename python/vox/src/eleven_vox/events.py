"""Shared typed events for PCM conversations and WebRTC control."""

import json
from dataclasses import dataclass
from enum import StrEnum
from typing import Any
from . import vox_pb2 as p
from .transcription import SpeechContext, context_of
from .transport import Protocol


class _OpenEnum(StrEnum):
    @classmethod
    def _missing_(cls, value):
        member = str.__new__(cls, value)
        member._name_ = "UNKNOWN"
        member._value_ = value
        return member


class State(_OpenEnum):
    """Turn state preserving unrecognized server values."""

    IDLE = "idle"
    LISTENING = "listening"
    THINKING = "thinking"
    SPEAKING = "speaking"
    PAUSED = "paused"
    INTERRUPTED = "interrupted"


class ErrorCode(_OpenEnum):
    """Conversation failure categories with forward-compatible string values."""

    TURN_STATE = "response_rejected_turn_state"
    USER_SPEECH = "response_rejected_user_speech"
    STALE = "response_stale_generation"
    ACTIVE = "response_already_active"
    RESPONSE_FAILED = "response_failed"
    COMMAND_INVALID = "command_invalid"
    COMMAND_FAILED = "command_failed"
    SESSION_FAILED = "session_failed"


@dataclass(frozen=True)
class Error:
    """An in-call rejection or asynchronous failure."""

    code: ErrorCode
    message: str
    recoverable: bool
    generation_id: str


@dataclass(frozen=True)
class StateChanged:
    """Previous and current turn state."""

    state: State
    previous_state: State


@dataclass(frozen=True)
class TranscriptDone:
    """Committed speech, with the preview it confirms when available."""

    transcript: str
    language: str
    start_ms: int
    end_ms: int
    eou_probability: float | None
    words: list[p.WordTimestamp]
    speech_context: SpeechContext | None
    preview_id: int | None


@dataclass(frozen=True)
class BrowserEvent:
    """Application-defined event from the browser."""

    name: str
    json: Any


@dataclass(frozen=True)
class Accepted:
    """Vox accepted this generation and selected the output settings."""

    generation_id: str
    response_id: str
    output: p.ConversationResponseOutput


@dataclass(frozen=True)
class Rejected(Error):
    """The matching start was rejected without closing the event stream."""


Event = (
    Error
    | StateChanged
    | TranscriptDone
    | BrowserEvent
    | p.ConversationSessionCreated
    | p.ConversationSpeechStarted
    | p.ConversationSpeechStopped
    | p.ConversationTranscriptDelta
    | p.ConversationTurnPreview
    | p.ConversationTurnPreviewRevoked
    | p.ConversationTurnEouPredicted
    | p.ConversationResponseCreated
    | p.ConversationResponseCommitted
    | p.ConversationAudioDelta
    | p.ConversationAudioClear
    | p.ConversationAudioSuspend
    | p.ConversationAudioResume
    | p.ConversationInterruptionDetected
    | p.ConversationInterruptionFalsePositive
    | p.ConversationResponseCancelled
    | p.ConversationResponseSpokenText
    | p.ConversationResponseDone
    | p.RtcSessionAttached
    | p.RtcControlAnswer
    | p.RtcIceCandidate
    | p.RtcIceCandidatesComplete
    | p.RtcSignalingError
    | p.RtcControlClosed
    | p.RtcWireEvent
)


def decode(msg) -> Event:
    """Unwrap either transport into one ordered event vocabulary."""
    key = msg.WhichOneof("msg")
    if not key:
        raise Protocol("empty server event")
    value = getattr(msg, key)
    if isinstance(msg, p.RtcControlServerMessage):
        if key == "conversation":
            return decode(value)
        if key == "browser_event":
            try:
                return BrowserEvent(value.event, json.loads(value.payload_json))
            except ValueError:
                raise Protocol("invalid browser JSON") from None
        return value
    if key == "state_changed":
        return StateChanged(State(value.state), State(value.previous_state))
    if key == "error":
        return Error(
            ErrorCode(value.code), value.message, value.recoverable, value.generation_id
        )
    if key == "transcript_done":
        return TranscriptDone(
            value.transcript,
            value.language,
            value.start_ms,
            value.end_ms,
            value.eou_probability if value.HasField("eou_probability") else None,
            list(value.words),
            context_of(value),
            value.preview_id if value.HasField("preview_id") else None,
        )
    return value
