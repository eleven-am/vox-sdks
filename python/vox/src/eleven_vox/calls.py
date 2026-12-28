"""Single-reader bidirectional calls with independent response waiters."""

import asyncio
from enum import Enum, auto
from collections.abc import AsyncIterator
from .events import Event
import json
from dataclasses import dataclass, asdict
from typing import Any
from uuid import uuid4
import grpc
from . import vox_pb2 as p
from .events import Accepted, Rejected, Error, decode
from .errors import Closed, Timeout, Protocol, VoxError

ResponseStart = p.ConversationResponseStart
"""Vox generation proposal, including optional output and supersession settings."""

_EVENT_LIMIT = 4096
_CLOSE_TIMEOUT = 5


class _Phase(Enum):
    OPEN = auto()
    CLOSING = auto()
    ENDED = auto()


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


def _session_update(config):
    return p.ConversationSessionUpdate(**asdict(config))


class _Call:
    _message: Any

    def __init__(self, call, first):
        self._call = call
        self._pending: dict[str, asyncio.Future] = {}
        self._events: asyncio.Queue = asyncio.Queue(_EVENT_LIMIT + 1)
        self._events.put_nowait(first)
        self._lock = asyncio.Lock()
        self._phase = _Phase.OPEN
        self._claimed = False
        self._reader = asyncio.create_task(self._pump())

    def _terminal(self, _event):
        return False

    async def _pump(self):
        failure: VoxError | None = None
        try:
            while (msg := await self._call.read()) is not grpc.aio.EOF:
                event = decode(msg)
                if self._events.qsize() >= _EVENT_LIMIT:
                    raise Closed("event consumer stalled")
                self._events.put_nowait(event)
                self._resolve(event)
                if self._terminal(event):
                    break
            if self._call.cancelled():
                failure = Closed("channel closed")
        except asyncio.CancelledError:
            failure = Closed("channel closed")
        except VoxError as exc:
            failure = exc
        except (KeyError, ValueError, TypeError):
            failure = Protocol("malformed call event")
        finally:
            self._phase = _Phase.ENDED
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
        """Yield events once. Over 4096 queued events ends the call with Closed. Raise stream failures or RuntimeError on reuse."""
        if self._claimed:
            raise RuntimeError("event stream already claimed")
        self._claimed = True
        while (item := await self._events.get()) is not None:
            if isinstance(item, VoxError):
                raise item
            yield item

    async def _send(self, **fields):
        async with self._lock:
            if self._phase is not _Phase.OPEN or self._call.done():
                raise Closed()
            await self._call.write(self._message(**fields))

    async def configure(self, config: SessionConfig):
        """Configure RTC after attachment. Converse rejects repeat updates with command_invalid. A finished stream raises Closed."""
        await self._send(session_update=_session_update(config))

    async def start_response(self, start: ResponseStart):
        """Propose an output generation without awaiting acceptance. A finished stream raises Closed."""
        await self._send(response_start=start)

    async def append_text(self, text: str, generation: str = ""):
        """Append one text delta to a generation. A finished stream raises Closed."""
        await self._send(
            response_delta=p.ConversationResponseDelta(
                delta=text, generation_id=generation
            )
        )

    async def commit(self, generation: str = ""):
        """Finish submitting text for this generation. A finished stream raises Closed."""
        await self._send(
            response_commit=p.ConversationResponseCommit(generation_id=generation)
        )

    async def cancel(self, generation: str = ""):
        """Request cancellation of the active response. A finished stream raises Closed."""
        await self._send(
            response_cancel=p.ConversationResponseCancel(generation_id=generation)
        )

    async def start_response_and_wait(
        self, start: ResponseStart, timeout: float = 10
    ) -> Accepted | Rejected:
        """Return creation or rejection. Timeout carries generation_id. Closed means the stream ended."""
        request = ResponseStart()
        request.CopyFrom(start)
        key = request.generation_id or str(uuid4())
        request.generation_id = key
        if key in self._pending:
            raise ValueError("generation already pending")
        future = asyncio.get_running_loop().create_future()
        self._pending[key] = future
        try:
            async with asyncio.timeout(timeout):
                await self.start_response(request)
                return await future
        except TimeoutError:
            raise Timeout("response start", key) from None
        finally:
            self._pending.pop(key, None)

    async def supersede_response_and_wait(
        self, old_generation: str, start: ResponseStart, timeout: float = 10
    ) -> Accepted | Rejected:
        """Propose a replacement for the named generation. A finished stream raises Closed."""
        request = ResponseStart()
        request.CopyFrom(start)
        request.supersedes_generation_id = old_generation
        return await self.start_response_and_wait(request, timeout)

    async def speak_text(
        self, text: str, options: ResponseStart | None = None
    ) -> Accepted | Rejected:
        """Return acceptance after commit or the rejection, also preserved on events()."""
        result = await self.start_response_and_wait(options or ResponseStart())
        if isinstance(result, Rejected):
            return result
        await self.append_text(text, result.generation_id)
        await self.commit(result.generation_id)
        return result

    async def _finish(self, last=None):
        try:
            async with asyncio.timeout(_CLOSE_TIMEOUT):
                async with self._lock:
                    if self._phase is _Phase.OPEN and not self._call.done():
                        self._phase = _Phase.CLOSING
                        if last is not None:
                            await self._call.write(last)
                        await self._call.done_writing()
                await asyncio.shield(self._reader)
        except (TimeoutError, Closed):
            self._call.cancel()
        except asyncio.CancelledError:
            self._call.cancel()
            raise


class Conversation(_Call):
    """Ends with its stream without reconnect. The device must cancel echoes.
    The caller plays audio and must obey AudioSuspend, AudioResume and AudioClear.
    """

    _message = p.ConverseClientMessage

    @classmethod
    async def open(cls, call, config: SessionConfig, timeout: float):
        """Return a configured call after SessionCreated or raise CommandRejected or Timeout."""
        first = cls._message(session_update=_session_update(config))
        return cls(
            call, decode(await call.handshake(first, "session_created", timeout))
        )

    async def send_audio(self, pcm16: bytes, sample_rate: int = 0):
        """Send one mono PCM16 frame. A finished stream raises Closed."""
        await self._send(
            audio_append=p.ConversationAudioAppend(pcm16=pcm16, sample_rate=sample_rate)
        )

    async def close(self):
        """Half-close once, draining for at most five seconds before cancellation."""
        await self._finish()


class RtcCall(_Call):
    """Creator-only control without reattachment. ResponseDone marks the last
    packet sent by Vox, not playback by the device.
    """

    _message = p.RtcControlClientMessage

    def __init__(self, call, first):
        self.session_id = first.session_id
        super().__init__(call, first)

    @classmethod
    async def open(cls, call, session_id: str, timeout: float):
        """Wait for creator attachment or raise CommandRejected or Timeout."""
        first = cls._message(attach={"session_id": session_id})
        attached = await call.handshake(first, "attached", timeout)
        if attached.attached.session_id != session_id:
            call.cancel()
            raise Protocol("unexpected attached session")
        return cls(call, decode(attached))

    def _terminal(self, event):
        return isinstance(event, p.RtcControlClosed)

    async def send_offer(
        self, sdp: str, restart: bool = False, generation: int | None = None
    ):
        """Relay an SDP offer with optional ICE restart generation. A finished stream raises Closed."""
        await self._send(
            offer=p.RtcControlOffer(
                offer={"type": "offer", "sdp": sdp},
                restart=restart,
                generation=generation,
            )
        )

    async def send_candidate(self, candidate: p.RtcIceCandidate):
        """Relay a trickled candidate with optional generation. A finished stream raises Closed."""
        await self._send(candidate=candidate)

    async def send_candidates_complete(self, generation: int | None = None):
        """Relay the end-of-candidates marker. A finished stream raises Closed."""
        await self._send(
            candidates_complete=p.RtcIceCandidatesComplete(generation=generation)
        )

    async def send_client_event(self, name: str, json_data: Any):
        """Send a JSON application event to the browser. A finished stream raises Closed."""
        await self._send(
            client_event=p.RtcClientEvent(
                event=name, payload_json=json.dumps(json_data)
            )
        )

    async def close(self, reason: str = ""):
        """Send the close reason once and cancel after five seconds without raising Timeout."""
        await self._finish(self._message(close=p.RtcControlClose(reason=reason)))
