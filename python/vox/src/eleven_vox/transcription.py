"""Transcript and audio streaming types."""

from dataclasses import dataclass
from typing import NamedTuple
from collections.abc import AsyncGenerator
from .speech_context import SpeechContext, context_of
import grpc
import asyncio
from . import vox_pb2 as p
from .errors import Closed, Protocol


@dataclass(frozen=True)
class Transcript:
    """One completed recording and its timed segments.

    The transcript is delivered with speech_context set to None when enrichment
    is absent, malformed or unsupported.
    """

    model: str
    text: str
    language: str
    duration_ms: int
    processing_ms: int
    segments: list[p.TranscriptSegment]
    speech_context: SpeechContext | None


def transcript(msg) -> Transcript:
    """Project the supported unary transcript fields."""
    return Transcript(
        msg.model,
        msg.text,
        msg.language,
        msg.duration_ms,
        msg.processing_ms,
        list(msg.segments),
        context_of(msg),
    )


@dataclass(frozen=True)
class SpeechStarted:
    """Start of an utterance in milliseconds."""

    ms: int


@dataclass(frozen=True)
class SpeechStopped:
    """End of an utterance in milliseconds."""

    ms: int


@dataclass(frozen=True)
class Partial:
    """Provisional transcript interval."""

    text: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True)
class Final:
    """Completed utterance with optional timing and context.

    The transcript is delivered with speech_context set to None when enrichment
    is absent, malformed or unsupported.
    """

    text: str
    start_ms: int
    end_ms: int
    audio_duration_ms: int
    processing_duration_ms: int
    model: str
    eou_probability: float | None
    words: list[p.WordTimestamp]
    segments: list[p.TranscriptSegment]
    speech_context: SpeechContext | None


def _event(msg):
    match msg.WhichOneof("msg"):
        case "speech_started":
            return SpeechStarted(msg.speech_started.timestamp_ms)
        case "speech_stopped":
            return SpeechStopped(msg.speech_stopped.timestamp_ms)
        case "error":
            return msg.error
        case "transcript":
            t = msg.transcript
            if t.is_partial:
                return Partial(t.text, t.start_ms, t.end_ms)
            return Final(
                t.text,
                t.start_ms,
                t.end_ms,
                t.audio_duration_ms,
                t.processing_duration_ms,
                t.model,
                t.eou_probability if t.HasField("eou_probability") else None,
                list(t.words),
                list(t.segments),
                context_of(t),
            )
        case _:
            raise Protocol("unexpected transcription response")


class TranscriptionInput:
    """Write audio frames in order and finish once."""

    def __init__(self, call):
        self._call = call
        self._finished = False
        self._lock = asyncio.Lock()

    async def _send(self, **frame):
        async with self._lock:
            if self._finished or self._call.done():
                raise Closed()
            self._finished = "end_of_stream" in frame
            await self._call.write(p.StreamInput(**frame))

    async def send_pcm(self, data: bytes, sample_rate: int = 0):
        """Append signed mono PCM16 samples or raise Closed or Rpc."""
        await self._send(audio=p.AudioFrame(pcm16=data, sample_rate=sample_rate))

    async def send_opus(self, data: bytes, rate: int, channels: int):
        """Append a single Opus packet or raise Closed or Rpc."""
        await self._send(
            opus_frame=p.OpusFrame(data=data, sample_rate=rate, channels=channels)
        )

    async def send_encoded(self, data: bytes, format: str):
        """Append an encoded audio frame or raise Closed or Rpc."""
        await self._send(encoded_audio=p.EncodedAudioFrame(data=data, format=format))

    async def finish(self):
        """Request final transcription and half-close input."""
        await self._send(end_of_stream=p.EndOfStream())
        await self._call.done_writing()


async def _events(call):
    try:
        while (msg := await call.read()) is not grpc.aio.EOF:
            yield _event(msg)
    finally:
        call.cancel()


class TranscriptionStream(NamedTuple):
    """Configured input and the ordered server event iterator."""

    input: TranscriptionInput
    events: AsyncGenerator[
        SpeechStarted | SpeechStopped | Partial | Final | p.StreamErrorMessage, None
    ]

    @classmethod
    async def open(cls, call, config, timeout=5):
        """Return both halves after ready, or raise CommandRejected or Timeout."""
        await call.handshake(p.StreamInput(config=config), "ready", timeout)
        return cls(TranscriptionInput(call), _events(call))
