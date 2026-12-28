"""Transcript and audio streaming types."""

from dataclasses import dataclass
from google.protobuf.json_format import MessageToDict
import grpc
import asyncio
from . import vox_pb2 as p, vox_pb2_grpc as g
from .transport import Closed, Protocol


@dataclass(frozen=True)
class Span:
    """A detected sound, vocalization or emotion interval."""

    label: str
    start_ms: int
    end_ms: int
    score: float | None = None


@dataclass(frozen=True)
class SpeechContext:
    """Version two speech context with absent tracks preserved."""

    schema_version: int
    status: str
    emotions: list[Span] | None = None
    vocal: list[Span] | None = None
    sounds: list[Span] | None = None
    unavailable: list[str] | None = None


def context_of(msg):
    """Decode optional context without inventing missing tracks."""
    if not msg.HasField("speech_context"):
        return None
    try:
        return _context(MessageToDict(msg.speech_context))
    except (KeyError, ValueError, TypeError, OverflowError):
        raise Protocol("malformed speech context") from None


def _context(data):
    unavailable = data.get("unavailable")
    if unavailable is not None and (
        not isinstance(unavailable, list)
        or not all(isinstance(x, str) for x in unavailable)
    ):
        raise Protocol("invalid unavailable tracks")
    if not isinstance(data.get("status"), str):
        raise Protocol("invalid speech context status")
    if data.get("schema_version") != 2:
        raise Protocol("expected speech context v2")

    def track(key):
        if data.get(key) is None:
            return None
        return [
            Span(v["label"], int(v["start_ms"]), int(v["end_ms"]), v.get("score"))
            for v in data[key]
        ]

    return SpeechContext(
        2,
        data["status"],
        track("emotions"),
        track("vocal"),
        track("sounds"),
        data.get("unavailable"),
    )


@dataclass(frozen=True)
class Transcript:
    """One completed recording and its timed segments."""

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
class Final(Partial):
    """Completed utterance with optional timing and context."""

    audio_duration_ms: int
    processing_duration_ms: int
    model: str
    eou_probability: float | None
    words: list[p.WordTimestamp]
    segments: list[p.TranscriptSegment]
    speech_context: SpeechContext | None
    is_partial: bool = False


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
        """Append signed mono PCM16 samples."""
        await self._send(audio=p.AudioFrame(pcm16=data, sample_rate=sample_rate))

    async def send_opus(self, data: bytes, rate: int, channels: int):
        """Append a single Opus packet."""
        await self._send(
            opus_frame=p.OpusFrame(data=data, sample_rate=rate, channels=channels)
        )

    async def send_encoded(self, data: bytes, format: str):
        """Append an encoded audio frame."""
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


async def open_transcription(rpc, config):
    """Wait for the configuration acknowledgement before exposing input."""
    call = await rpc.open(g.StreamingServiceStub(rpc.channel).StreamTranscribe)
    try:
        await call.write(p.StreamInput(config=config))
        first = await call.read()
        if first is grpc.aio.EOF:
            raise Closed()
        if first.HasField("error"):
            reason = first.error.message
            if call.token:
                reason = reason.replace(call.token, "[redacted]")
            raise Protocol(
                f"transcription configuration rejected before ready: {reason}"
            )
        if not first.HasField("ready"):
            raise Protocol("expected ready")
        return TranscriptionInput(call), _events(call)
    except BaseException:
        call.cancel()
        raise
