"""Async Vox speech and realtime calls."""

from .gateway import Gateway, SessionRefusal

from .client import Client, AudioChunk, Audio, EncodedChunk, EncodedFormat
from .transport import TokenSource
from .speech_context import Span, SpeechContext
from .errors import (
    ErrorCode,
    CommandRejected,
    VoxError,
    InvalidToken,
    TokenUnavailable,
    Protocol,
    Closed,
    Timeout,
    Rpc,
)
from .calls import Conversation, RtcCall, SessionConfig, ResponseStart
from .events import (
    Event,
    State,
    StateChanged,
    Error,
    TranscriptDone,
    Accepted,
    Rejected,
    BrowserEvent,
)
from .transcription import (
    Transcript,
    TranscriptionStream,
    TranscriptionInput,
    Partial,
    Final,
    SpeechStarted,
    SpeechStopped,
)
from .vox_pb2 import (
    StreamConfig,
    RtcIceCandidate,
    RtcSessionBootstrap as RtcBootstrap,
    ConversationResponseOutput as ResponseOutput,
)

__all__ = [
    "Audio",
    "TranscriptionStream",
    "Event",
    "Span",
    "CommandRejected",
    "Gateway",
    "SessionRefusal",
    "Client",
    "AudioChunk",
    "EncodedChunk",
    "EncodedFormat",
    "VoxError",
    "InvalidToken",
    "TokenUnavailable",
    "Protocol",
    "Closed",
    "Timeout",
    "Rpc",
    "TokenSource",
    "Conversation",
    "RtcCall",
    "SessionConfig",
    "ResponseStart",
    "State",
    "ErrorCode",
    "StateChanged",
    "Error",
    "TranscriptDone",
    "Accepted",
    "Rejected",
    "BrowserEvent",
    "Transcript",
    "SpeechContext",
    "TranscriptionInput",
    "Partial",
    "Final",
    "SpeechStarted",
    "SpeechStopped",
    "StreamConfig",
    "RtcIceCandidate",
    "RtcBootstrap",
    "ResponseOutput",
]
