"""Single-reader bidirectional calls with independent response waiters."""

import asyncio
from collections.abc import AsyncIterator
from .events import Event
import json
from dataclasses import dataclass, asdict
from typing import Any
from uuid import uuid4
import grpc
from . import vox_pb2 as p
from .events import Accepted, Rejected, Error, decode
from .transport import Closed, Timeout, Protocol, VoxError

ResponseStart = p.ConversationResponseStart


@dataclass(frozen=True)
class SessionConfig:
    """Optional session settings. Empty values select Vox defaults."""

    stt_model: str = ""
    tts_model: str = ""
    voice: str = ""
    language: str = ""
    sample_rate: int = 0
    turn_profile: str = ""
    include_word_timestamps: bool = False
    speech_context: bool = False
    turn_previews: bool = False


def _update(config):
    return p.ConversationSessionUpdate(**asdict(config))


class _Call:
    _message: Any

    def __init__(self, call):
        self._call = call
        self._pending: dict[str, asyncio.Future] = {}
        self._events: asyncio.Queue = asyncio.Queue()
        self._lock = asyncio.Lock()
        self._ended = False
        self._closing = False
        self._claimed = False

    async def _begin(self, first, expected, timeout):
        try:
            async with asyncio.timeout(timeout):
                await self._call.write(first)
                msg = await self._call.read()
                if msg is grpc.aio.EOF:
                    raise Closed()
                if not msg.HasField(expected):
                    raise Protocol(f"expected {expected}")
            self._events.put_nowait(decode(msg))
            self._reader = asyncio.create_task(self._pump())
            return self
        except TimeoutError:
            self._call.cancel()
            raise Timeout(expected) from None
        except BaseException:
            self._call.cancel()
            raise

    async def _pump(self):
        failure = None
        try:
            while (msg := await self._call.read()) is not grpc.aio.EOF:
                event = decode(msg)
                self._events.put_nowait(event)
                self._resolve(event)
                if isinstance(event, p.RtcControlClosed):
                    break
        except VoxError as exc:
            failure = exc
        except (KeyError, ValueError, TypeError):
            failure = Protocol("malformed call event")
        finally:
            self._ended = True
            self._call.cancel()
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(failure or Closed())
            self._events.put_nowait(failure)

    def _resolve(self, event):
        if not isinstance(event, (p.ConversationResponseCreated, Error)):
            return
        key = event.generation_id
        future = self._pending.get(key)
        if future is None or future.done():
            return
        if isinstance(event, Error):
            future.set_result(
                Rejected(event.code, event.message, event.recoverable, key)
            )
        else:
            future.set_result(Accepted(key, event.response_id, event.output))

    async def events(self) -> AsyncIterator[Event]:
        """Read the single ordered stream, including events consumed by helpers."""
        if self._claimed:
            raise Closed("event stream already claimed")
        self._claimed = True
        while (item := await self._events.get()) is not None:
            if isinstance(item, VoxError):
                raise item
            yield item

    async def _send(self, **fields):
        async with self._lock:
            if self._closing or self._ended or self._call.done():
                raise Closed()
            await self._call.write(self._message(**fields))

    async def configure(self, config: SessionConfig):
        """Update the session's voice and transcription settings."""
        await self._send(session_update=_update(config))

    async def start_response(self, start: ResponseStart):
        """Propose an output generation without awaiting acceptance."""
        await self._send(response_start=start)

    async def append_text(self, text: str, generation: str = ""):
        """Append one text delta to a generation."""
        await self._send(
            response_delta=p.ConversationResponseDelta(
                delta=text, generation_id=generation
            )
        )

    async def commit(self, generation: str = ""):
        """Finish submitting text for this generation."""
        await self._send(
            response_commit=p.ConversationResponseCommit(generation_id=generation)
        )

    async def cancel(self, generation: str = ""):
        """Request cancellation of the active response."""
        await self._send(
            response_cancel=p.ConversationResponseCancel(generation_id=generation)
        )

    async def start_response_and_wait(
        self, start: ResponseStart, timeout: float = 10
    ) -> Accepted | Rejected:
        """Await only this generation's creation or rejection."""
        request = ResponseStart()
        request.CopyFrom(start)
        key = request.generation_id or str(uuid4())
        request.generation_id = key
        if key in self._pending:
            raise Protocol("generation already pending")
        future = asyncio.get_running_loop().create_future()
        self._pending[key] = future
        try:
            async with asyncio.timeout(timeout):
                await self.start_response(request)
                return await future
        except TimeoutError:
            raise Timeout("response start") from None
        finally:
            self._pending.pop(key, None)

    async def supersede_response_and_wait(
        self, old_generation: str, start: ResponseStart, timeout: float = 10
    ):
        """Propose a replacement for the named generation."""
        request = ResponseStart()
        request.CopyFrom(start)
        request.supersedes_generation_id = old_generation
        return await self.start_response_and_wait(request, timeout)

    async def speak_text(self, text: str, options: ResponseStart | None = None) -> str:
        """Submit one accepted delta and commit. Rejections remain visible on events()."""
        result = await self.start_response_and_wait(options or ResponseStart())
        if isinstance(result, Accepted):
            await self.append_text(text, result.generation_id)
            await self.commit(result.generation_id)
        return result.generation_id

    async def _finish(self, last=None):
        async with self._lock:
            if not self._ended and not self._closing:
                self._closing = True
                if last is not None:
                    await self._call.write(last)
                await self._call.done_writing()
        await self._reader


class Conversation(_Call):
    """Ends with its stream without reconnect. The device must cancel echoes.
    The caller plays audio and must obey AudioSuspend, AudioResume and AudioClear.
    """

    _message = p.ConverseClientMessage

    async def _start(self, config: SessionConfig, timeout: float):
        """Send session_update first and wait for SessionCreated."""
        return await self._begin(
            self._message(session_update=_update(config)), "session_created", timeout
        )

    async def send_audio(self, pcm16: bytes, sample_rate: int = 0):
        """Send one mono PCM16 frame."""
        await self._send(
            audio_append=p.ConversationAudioAppend(pcm16=pcm16, sample_rate=sample_rate)
        )

    async def close(self):
        """Half-close input and drain remaining events."""
        await self._finish()


class RtcCall(_Call):
    """Creator-only control without reattachment. ResponseDone marks the last
    packet sent by Vox, not playback by the device.
    """

    _message = p.RtcControlClientMessage

    async def _start(self, session_id: str, timeout: float):
        """Attach before sending any signaling or conversation commands."""
        return await self._begin(
            self._message(attach={"session_id": session_id}), "attached", timeout
        )

    async def send_offer(
        self, sdp: str, restart: bool = False, generation: int | None = None
    ):
        """Relay an SDP offer with optional ICE restart generation."""
        await self._send(
            offer=p.RtcControlOffer(
                offer={"type": "offer", "sdp": sdp},
                restart=restart,
                generation=generation,
            )
        )

    async def send_candidate(self, candidate: p.RtcIceCandidate):
        """Relay a trickled candidate with optional generation."""
        await self._send(candidate=candidate)

    async def send_candidates_complete(self, generation: int | None = None):
        """Relay the end-of-candidates marker."""
        await self._send(
            candidates_complete=p.RtcIceCandidatesComplete(generation=generation)
        )

    async def send_client_event(self, name: str, json_data: Any):
        """Send a JSON application event to the browser."""
        await self._send(
            client_event=p.RtcClientEvent(
                event=name, payload_json=json.dumps(json_data)
            )
        )

    async def close(self, reason: str = ""):
        """Request session closure and wait for server termination."""
        await self._finish(self._message(close=p.RtcControlClose(reason=reason)))
