"""ASGI browser relay for the existing Vox browser client."""

import asyncio
from collections.abc import Callable, Awaitable
from .calls import RtcCall, SessionConfig
from .browser import Close, Offer, InvalidCommand, parse_command, conversation_frame
import json
from google.protobuf.json_format import MessageToDict
from . import vox_pb2 as p
from .client import Client
from .events import BrowserEvent, Event
from .errors import VoxError, Protocol

_CALLBACK_LIMIT = 128


async def _emit(send, kind, data, identity=None):
    frame = {"type": kind, "data": data}
    if identity is not None:
        frame["id"] = identity
    await send({"type": "websocket.send", "text": json.dumps(frame)})


def _browser_fields(c):
    return MessageToDict(c, always_print_fields_with_no_presence=True)


class _Relay:
    def __init__(self, call, send, on_event):
        self.on_event = on_event
        self.notifications: asyncio.Queue = asyncio.Queue(maxsize=_CALLBACK_LIMIT)
        self.call = call
        self.send = send
        self.pending: dict[int | None, str | None] = {}
        self.generated = False
        self.session_id = call.session_id

    async def inbound(self, receive):
        while True:
            frame = await receive()
            if frame["type"] == "websocket.disconnect":
                return
            try:
                command = parse_command(frame, self.generated, self.pending)
            except InvalidCommand as exc:
                await _emit(
                    self.send,
                    "gateway.error",
                    {"code": "command_invalid", "message": "Invalid RTC command"},
                    exc.identity,
                )
                continue
            if isinstance(command, Close):
                await self.call.close(command.reason)
                return
            await self.dispatch(command)

    async def dispatch(self, command):
        if isinstance(command, Offer):
            self.pending[command.generation] = command.identity
            self.generated = command.generation is not None
            await self.call.send_offer(command.sdp, command.restart, command.generation)
        elif isinstance(command, p.RtcIceCandidatesComplete):
            await self.call.send_candidates_complete(
                command.generation if command.HasField("generation") else None
            )
        else:
            await self.call.send_candidate(command)

    async def outbound(self):
        async for event in self.call.events():
            if self.on_event:
                try:
                    self.notifications.put_nowait(event)
                except asyncio.QueueFull as exc:
                    raise VoxError("application callback stalled") from exc
            await self.forward(event)

    async def forward(self, event):
        if isinstance(event, p.RtcWireEvent):
            try:
                payload = json.loads(event.payload_json)
            except ValueError as exc:
                raise Protocol("invalid wire JSON") from exc
            await _emit(self.send, event.type, payload)
        elif isinstance(event, BrowserEvent):
            await _emit(
                self.send,
                "browser.event",
                {"event": event.name, "payload": event.json},
            )
        elif isinstance(event, p.RtcControlClosed):
            await _emit(self.send, "rtc.session.closed", {"reason": event.reason})
        elif isinstance(
            event,
            (
                p.RtcControlAnswer,
                p.RtcSignalingError,
                p.RtcIceCandidate,
                p.RtcIceCandidatesComplete,
            ),
        ):
            await self.signal(event)
        elif not isinstance(event, (p.RtcSessionAttached, p.ConversationAudioDelta)):
            frame = conversation_frame(event, self.session_id)
            await _emit(self.send, frame["type"], frame["data"])

    async def signal(self, event):
        generation = event.generation if event.HasField("generation") else None
        data = _browser_fields(event)
        data.pop("generation", None)
        identity = None
        if isinstance(event, (p.RtcControlAnswer, p.RtcSignalingError)):
            kind = (
                "rtc.answer"
                if isinstance(event, p.RtcControlAnswer)
                else "rtc.signaling_error"
            )
            key = generation
            if key is None and len(self.pending) == 1:
                key = next(iter(self.pending))
            identity = self.pending.pop(key, None)
        else:
            kind = "rtc.ice_candidate"
            data = {"candidate": data if isinstance(event, p.RtcIceCandidate) else None}
        if generation is not None:
            data["generation"] = generation
        await _emit(self.send, kind, data, identity)

    async def notify(self):
        try:
            while True:
                await self.on_event(self.call, await self.notifications.get())
        except Exception as exc:
            raise VoxError("application callback failed") from exc

    async def run(self, receive):
        tasks = [
            asyncio.create_task(self.inbound(receive)),
            asyncio.create_task(self.outbound()),
        ]
        if self.on_event:
            tasks.append(asyncio.create_task(self.notify()))
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


class SessionRefusal(Exception):
    """Raise from on_session with a browser-safe public reason."""

    def __init__(self, reason: str):
        if not reason or len(reason.encode()) > 123:
            raise ValueError("expected a WebSocket close reason of 1 to 123 bytes")
        super().__init__(reason)


class Gateway:
    """Mount behind application authentication at the browser signaling endpoint.

    Before gateway.ready, on_session(scope,call) configures the call or raises SessionRefusal with a public reason.
    Unexpected hook failures propagate as VoxError after a sanitized browser error.
    Without a hook, Vox defaults are requested. Async on_event(call, event) receives ordered notifications independently of
    signaling. Use call for commands only. The gateway owns its event iterator.
    A failing or stalled callback closes the session and raises VoxError with the original cause.
    """

    def __init__(
        self,
        client: Client,
        on_event: Callable[[RtcCall, Event], Awaitable[None]] | None = None,
        *,
        on_session: Callable[[dict, RtcCall], Awaitable[None]] | None = None,
    ):
        self._created = on_session
        self._on_event = on_event
        self._client = client

    async def _configure(self, scope, call):
        if self._created is None:
            await call.configure(SessionConfig())
            return
        try:
            await self._created(scope, call)
        except SessionRefusal:
            raise
        except Exception as exc:
            raise VoxError("session refused") from exc

    async def __call__(self, scope, receive, send):
        """Serve one authenticated ASGI WebSocket scope."""
        if (
            scope["type"] != "websocket"
            or (await receive())["type"] != "websocket.connect"
        ):
            return
        await send({"type": "websocket.accept"})
        reason = ""
        try:
            session = await self._client.create_rtc_session(browser_events=True)
            call = await self._client.attach_rtc(session.session_id)
            try:
                await self._configure(scope, call)
                await _emit(
                    send, "gateway.ready", {"session": _browser_fields(session)}
                )
                await _Relay(call, send, self._on_event).run(receive)
            except SessionRefusal as exc:
                reason = str(exc)
                await _emit(send, "gateway.error", {"message": reason})
            finally:
                await call.close(reason or "gateway_closed")
        except VoxError:
            await _emit(send, "gateway.error", {"message": "Vox session failed"})
            raise
        finally:
            await send(
                {
                    "type": "websocket.close",
                    "code": 1008 if reason else 1000,
                    "reason": reason,
                }
            )
