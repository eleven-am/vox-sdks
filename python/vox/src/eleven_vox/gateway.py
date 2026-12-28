"""ASGI browser relay for the existing Vox browser client."""

import asyncio
from dataclasses import asdict
import json
from google.protobuf.json_format import MessageToDict
from . import vox_pb2 as p
from .client import Client
from .events import BrowserEvent, Error
from .transport import VoxError


async def _emit(send, kind, data, identity=None):
    frame = {"type": kind, "data": data}
    if identity is not None:
        frame["id"] = identity
    await send({"type": "websocket.send", "text": json.dumps(frame)})


def _generation(data):
    value = data.get("generation")
    if value is not None and (type(value) is not int or not 0 < value < 2**53):
        raise ValueError
    return value


def _ice(c):
    return MessageToDict(c, always_print_fields_with_no_presence=True)


class _Relay:
    def __init__(self, call, send, on_event):
        self.on_event = on_event
        self.notifications: asyncio.Queue = asyncio.Queue(maxsize=128)
        self.call = call
        self.send = send
        self.pending: dict[int | None, str] = {}
        self.generated = False

    async def inbound(self, receive):
        while True:
            frame = await receive()
            if frame["type"] == "websocket.disconnect":
                return
            identity = None
            try:
                msg = json.loads(frame["text"])
                identity = msg.get("id")
                if await self.command(msg["type"], msg["data"], identity):
                    return
            except (TypeError, KeyError, AttributeError, ValueError, OverflowError):
                await _emit(
                    self.send,
                    "gateway.error",
                    {"code": "command_invalid", "message": "Invalid RTC command"},
                    identity,
                )

    async def command(self, kind, data, identity):
        if kind == "rtc.close":
            await self.call.close(data.get("reason", "client_closed"))
            return True
        generation = _generation(data)
        if self.generated and generation is None:
            raise ValueError
        if kind == "rtc.offer":
            offer = data["offer"]
            if (
                offer["type"] != "offer"
                or not isinstance(offer["sdp"], str)
                or not offer["sdp"].strip()
                or not isinstance(data.get("restart", False), bool)
                or generation in self.pending
            ):
                raise ValueError
            self.pending[generation] = identity
            self.generated = generation is not None
            await self.call.send_offer(
                offer["sdp"], data.get("restart", False), generation
            )
        elif kind == "rtc.ice_candidate":
            await self.candidate(data["candidate"], generation)
        else:
            raise ValueError
        return False

    async def candidate(self, c, generation):
        if c is None:
            await self.call.send_candidates_complete(generation)
            return
        await self.call.send_candidate(
            p.RtcIceCandidate(
                candidate=c["candidate"],
                sdp_mid=c.get("sdpMid"),
                sdp_m_line_index=c.get("sdpMLineIndex"),
                username_fragment=c.get("usernameFragment"),
                generation=generation,
            )
        )

    async def outbound(self):
        async for event in self.call.events():
            if self.on_event:
                try:
                    self.notifications.put_nowait(event)
                except asyncio.QueueFull:
                    raise VoxError("application callback stalled") from None
            if isinstance(event, Error):
                await _emit(self.send, "error", asdict(event))
            elif isinstance(event, p.RtcWireEvent):
                await _emit(self.send, event.type, json.loads(event.payload_json))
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

    async def signal(self, event):
        generation = event.generation if event.HasField("generation") else None
        data = _ice(event)
        data.pop("generation", None)
        identity = None
        if isinstance(event, (p.RtcControlAnswer, p.RtcSignalingError)):
            kind = (
                "rtc.answer"
                if isinstance(event, p.RtcControlAnswer)
                else "rtc.signaling_error"
            )
            identity = self.pending.pop(generation, None)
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
        except Exception:
            raise VoxError("application callback failed") from None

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


class Gateway:
    """Mount behind application authentication at the browser signaling endpoint.

    Async on_event(call, event) receives ordered notifications independently of
    signaling. Use call for commands only. The gateway owns its event iterator.
    A failing or stalled callback closes the session.
    """

    def __init__(self, client: Client, on_event=None):
        self._on_event = on_event
        self._client = client

    async def __call__(self, scope, receive, send):
        """Serve one authenticated ASGI WebSocket scope."""
        if (
            scope["type"] != "websocket"
            or (await receive())["type"] != "websocket.connect"
        ):
            return
        await send({"type": "websocket.accept"})
        try:
            session = await self._client.create_rtc_session(browser_events=True)
            call = await self._client.attach_rtc(session.session_id)
            try:
                await _emit(send, "gateway.ready", {"session": _ice(session)})
                await _Relay(call, send, self._on_event).run(receive)
            finally:
                await call.close("gateway_closed")
        except VoxError:
            await _emit(send, "gateway.error", {"message": "Vox session failed"})
        await send({"type": "websocket.close", "code": 1000})
