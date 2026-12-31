"""Async Vox client."""

from dataclasses import dataclass
from enum import Enum
from . import vox_pb2 as p, vox_pb2_grpc as g
from .transport import Transport, TokenSource, MAX_TRANSCRIBE_BYTES, _Stream
from .errors import Protocol
from typing import NamedTuple
from collections.abc import AsyncIterator
from .transcription import transcript, Transcript, TranscriptionStream
from .calls import Conversation, RtcCall, SessionConfig
import grpc
from typing import TypedDict, Unpack, Any
from .audio import pcm16


class TranscriptionOptions(TypedDict, total=False):
    """Optional unary recognition settings."""

    model: str
    language: str
    word_timestamps: bool
    format_hint: str
    speech_context: bool


class VoiceOptions(TypedDict, total=False):
    """Optional attributes of a new voice."""

    language: str
    format_hint: str
    gender: str
    reference_text: str


class SpeechOptions(TypedDict, total=False):
    """Optional synthesis controls."""

    model: str
    voice: str
    language: str
    speed: float
    params: dict[str, Any]


def _validate_options(options, schema):
    if options.keys() - schema.__annotations__.keys():
        raise ValueError("unsupported option")
    return options


@dataclass(frozen=True)
class AudioChunk:
    """Signed little-endian PCM and the sample rate reported by Vox."""

    pcm16: bytes
    sample_rate: int
    is_final: bool


class EncodedFormat(Enum):
    """Compressed formats accepted by Vox."""

    MP3 = p.SPEECH_FORMAT_MP3
    OPUS = p.SPEECH_FORMAT_OPUS


@dataclass(frozen=True)
class EncodedChunk:
    """Part of an MP3 or Ogg Opus file, with sample_rate in Hz. A chunk may split a frame."""

    data: bytes
    sample_rate: int
    is_final: bool


class Audio(NamedTuple):
    """Collected mono PCM16 samples and their rate in Hz."""

    pcm16: bytes
    sample_rate: int


class Client:
    """One reusable gRPC channel. Pass an async raw token source outside open loopback.

    Every RPC can raise Rpc, TokenUnavailable or InvalidToken. Streaming
    methods also raise Closed, Timeout or CommandRejected during startup."""

    def __init__(self, endpoint: str, token_source: TokenSource | None = None):
        self._rpc = Transport(endpoint, token_source)
        channel = self._rpc.channel
        self._health = g.HealthServiceStub(channel)
        self._transcription = g.TranscriptionServiceStub(channel)
        self._streaming = g.StreamingServiceStub(channel)
        self._conversation = g.ConversationServiceStub(channel)
        self._models = g.ModelServiceStub(channel)
        self._voices = g.SynthesisServiceStub(channel)
        self._rtc = g.RtcServiceStub(channel)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.close()

    async def close(self):
        """Release the channel and cancel outstanding RPCs."""
        await self._rpc.close()

    async def health(self) -> p.HealthResponse:
        """Read health or raise Rpc, TokenUnavailable or InvalidToken."""
        return await self._rpc.unary(self._health.Health, p.HealthRequest())

    async def list_models(self) -> p.ListModelsResponse:
        """Return installed models or raise Rpc, TokenUnavailable or InvalidToken."""
        return await self._rpc.unary(self._models.List, p.ListModelsRequest())

    async def show_model(self, name: str) -> p.ShowResponse:
        """Get model configuration and layers. Token and RPC failures raise VoxError."""
        return await self._rpc.unary(self._models.Show, p.ShowRequest(name=name))

    async def list_voices(self, model: str = "") -> p.ListVoicesResponse:
        """List voices optionally filtered by model. Token and RPC failures raise VoxError."""
        return await self._rpc.unary(
            self._voices.ListVoices, p.ListVoicesRequest(model=model)
        )

    async def create_voice(
        self, name: str, audio: bytes, **options: Unpack[VoiceOptions]
    ) -> p.CreateVoiceResponse:
        """Store a voice reference with optional language, gender and reference_text. Token and RPC failures raise VoxError."""
        return await self._rpc.unary(
            self._voices.CreateVoice,
            p.CreateVoiceRequest(
                name=name,
                audio=audio,
                **_validate_options(options, VoiceOptions),
            ),
        )

    async def delete_voice(self, id: str) -> p.DeleteVoiceResponse:
        """Remove a stored voice by ID. Token and RPC failures raise VoxError."""
        return await self._rpc.unary(
            self._voices.DeleteVoice, p.DeleteVoiceRequest(id=id)
        )

    async def transcribe(
        self, audio: bytes, **options: Unpack[TranscriptionOptions]
    ) -> Transcript:
        """Recognize up to 64 MiB. Oversize or bad options raise ValueError and RPC failures VoxError."""
        if len(audio) > MAX_TRANSCRIBE_BYTES:
            raise ValueError("use HTTP /v1/audio/transcriptions above 64 MiB")
        method = self._transcription.Transcribe
        result = await self._rpc.unary(
            method,
            p.TranscribeRequest(
                audio=audio, **_validate_options(options, TranscriptionOptions)
            ),
        )
        return transcript(result)

    async def stream_transcription(
        self, config: p.StreamConfig, timeout: float = 5
    ) -> TranscriptionStream:
        """Send config and await readiness before returning TranscriptionStream(input, events)."""
        return await TranscriptionStream.open(
            await self._rpc.open(self._streaming.StreamTranscribe), config, timeout
        )

    async def _synthesis(
        self, text: str, format: p.SpeechFormat, options: SpeechOptions
    ) -> _Stream:
        return await self._rpc.open(
            self._voices.Synthesize,
            p.SynthesizeRequest(
                input=text, format=format, **_validate_options(options, SpeechOptions)
            ),
        )

    async def synthesize_encoded(
        self, text: str, format: EncodedFormat, **options: Unpack[SpeechOptions]
    ) -> AsyncIterator[EncodedChunk]:
        """Stream encoded bytes. Only a successful RPC yields a final chunk.

        A format outside EncodedFormat or unsupported options raise ValueError.
        A missing or mismatched format echo, missing final chunk or audio after
        the final chunk raises Protocol. Token failures raise VoxError and RPC
        failures raise Rpc, including failures after audio has arrived.
        """
        if not isinstance(format, EncodedFormat):
            raise ValueError("expected MP3 or OPUS")
        call = await self._synthesis(text, format.value, options)
        try:
            while (chunk := await call.read()) is not grpc.aio.EOF:
                if chunk.format != format.value:
                    raise Protocol("unexpected speech format")
                if chunk.is_final and await call.read() is not grpc.aio.EOF:
                    raise Protocol("audio after final chunk")
                yield EncodedChunk(chunk.audio, chunk.sample_rate, chunk.is_final)
                if chunk.is_final:
                    return
            raise Protocol("missing final audio chunk")
        finally:
            call.cancel()

    async def synthesize_file(
        self, text: str, format: EncodedFormat, **options: Unpack[SpeechOptions]
    ) -> bytes:
        """Collect a complete encoded file or fail without returning partial audio.

        A format outside EncodedFormat or unsupported options raise ValueError.
        A missing or mismatched format echo, missing final chunk or audio after
        the final chunk raises Protocol. Token failures raise VoxError and RPC
        failures raise Rpc, including failures after audio has arrived.
        """
        data = bytearray()
        async for chunk in self.synthesize_encoded(text, format, **options):
            data.extend(chunk.data)
        return bytes(data)

    async def synthesize(
        self, text: str, **options: Unpack[SpeechOptions]
    ) -> AsyncIterator[AudioChunk]:
        """Stream PCM chunks with optional model, voice, language, speed and params. Token and RPC failures raise VoxError."""
        call = await self._synthesis(text, p.SPEECH_FORMAT_PCM, options)
        try:
            while (chunk := await call.read()) is not grpc.aio.EOF:
                yield AudioChunk(pcm16(chunk.audio), chunk.sample_rate, chunk.is_final)
        finally:
            call.cancel()

    async def synthesize_all(
        self, text: str, **options: Unpack[SpeechOptions]
    ) -> Audio:
        """Collect PCM and reject changes of sample rate. Token and RPC failures raise VoxError."""
        data = bytearray()
        rate = 0
        async for chunk in self.synthesize(text, **options):
            if rate and chunk.sample_rate != rate:
                raise Protocol("sample rate changed")
            rate = chunk.sample_rate
            data.extend(chunk.pcm16)
        if not rate:
            raise Protocol("missing audio rate")
        return Audio(bytes(data), rate)

    async def converse(self, config: SessionConfig, timeout: float = 5) -> Conversation:
        """Open a PCM conversation. The caller handles playback and echo cancellation."""
        method = self._conversation.Converse
        return await Conversation.open(await self._rpc.open(method), config, timeout)

    async def create_rtc_session(
        self, browser_events: bool | None = None
    ) -> p.RtcSessionBootstrap:
        """Create a session owned by the authenticated caller. Token and RPC failures raise VoxError."""
        req = p.RtcCreateSessionRequest()
        if browser_events is not None:
            req.browser_events = browser_events
        return await self._rpc.unary(self._rtc.CreateSession, req)

    async def attach_rtc(self, session_id: str, timeout: float = 10) -> RtcCall:
        """Attach as creator once. Vox cannot reattach a dropped backend stream."""
        return await RtcCall.open(
            await self._rpc.open(self._rtc.Control), session_id, timeout
        )
