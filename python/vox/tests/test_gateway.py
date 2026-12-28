from types import SimpleNamespace
import asyncio
import json
import pytest
import eleven_vox as v
from eleven_vox import vox_pb2 as p
from fake import run


async def relay(c, s):
    incoming = asyncio.Queue()
    incoming.put_nowait({"type": "websocket.connect"})
    output = []

    async def send(frame):
        if frame["type"] != "websocket.send":
            return
        msg = json.loads(frame["text"])
        output.append(msg)
        if msg["type"] == "gateway.ready":
            incoming.put_nowait(
                {
                    "type": "websocket.receive",
                    "text": json.dumps(
                        {
                            "type": "rtc.offer",
                            "data": {
                                "offer": {"type": "offer", "sdp": 2},
                                "generation": 2,
                            },
                        }
                    ),
                }
            )
        steps = {
            "gateway.ready": (
                "rtc.offer",
                {"offer": {"sdp": "abc", "type": "offer"}, "generation": 2},
            ),
            "rtc.answer": ("rtc.ice_candidate", {"candidate": None, "generation": 2}),
            "rtc.ice_candidate": ("rtc.close", {}),
        }
        if msg["type"] in steps:
            key, data = steps[msg["type"]]
            await incoming.put(
                {
                    "type": "websocket.receive",
                    "text": json.dumps({"id": "req", "type": key, "data": data}),
                }
            )

    received = []

    async def on_event(call, event):
        if isinstance(event, v.BrowserEvent):
            received.append(event.json)

    await v.Gateway(c, on_event)({"type": "websocket"}, incoming.get, send)
    assert s.bootstrap.browser_events, "offer abc generation 2 then null ICE"
    assert received == [[1]], "offer abc generation 2 then null ICE"
    assert output[0]["data"]["session"]["sessionId"] == "test", (
        "offer abc generation 2 then null ICE"
    )
    assert output[1]["type"] == "gateway.error", "offer abc generation 2 then null ICE"
    assert output[2] == {
        "type": "browser.event",
        "data": {"event": "test", "payload": [1]},
    }, "offer abc generation 2 then null ICE"
    assert output.pop(3)["type"] == "turn.state_changed", (
        "offer abc generation 2 then null ICE"
    )
    assert output[3]["id"] == "req", "offer abc generation 2 then null ICE"
    assert output[3]["data"]["answer"]["sdp"] == "abc", (
        "offer abc generation 2 then null ICE"
    )
    assert output[4]["data"] == {"candidate": None, "generation": 2}, (
        "offer abc generation 2 then null ICE"
    )
    assert s.commands == [
        "attach",
        "session_update",
        "offer",
        "candidates_complete",
        "close",
    ], "offer abc generation 2 then null ICE"


def test_relay():
    asyncio.run(run(relay))


@pytest.mark.parametrize("value", [0, -1, True, 2**53, "2"])
def test_invalid_generation(value):
    from eleven_vox.browser import parse_command, InvalidCommand

    frame = {
        "text": json.dumps(
            {
                "id": "req",
                "type": "rtc.ice_candidate",
                "data": {"candidate": None, "generation": value},
            }
        )
    }
    with pytest.raises(InvalidCommand) as exc:
        parse_command(frame, False, {})
    assert exc.value.identity == "req", f"generation={value!r}"


async def callback_failure(c, s):
    incoming = asyncio.Queue()
    incoming.put_nowait({"type": "websocket.connect"})
    output = []

    async def send(frame):
        output.append(frame)

    async def broken(call, event):
        raise LookupError("private diagnostic")

    with pytest.raises(v.VoxError) as exc:
        await v.Gateway(c, broken)({"type": "websocket"}, incoming.get, send)
    assert type(exc.value.__cause__) is LookupError, "callback: cause"
    assert output[-1]["type"] == "websocket.close", "callback: terminal frame"
    assert "private diagnostic" not in repr(output), "callback: browser exposure"


def test_callback_failure():
    asyncio.run(run(callback_failure))


@pytest.mark.parametrize("refuse", [True, False])
def test_pre_ready(refuse):
    async def check(c, s):
        incoming = asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        seen = []

        async def hook(scope, call):
            seen.append(scope["path"])
            if refuse:
                raise PermissionError
            await call.configure(v.SessionConfig(language="en"))

        async def send(frame):
            if frame["type"] == "websocket.send":
                seen.append(json.loads(frame["text"])["type"])
                incoming.put_nowait({"type": "websocket.disconnect"})

        app = v.Gateway(c, on_session=hook)
        run_app = app({"type": "websocket", "path": "/rtc"}, incoming.get, send)
        if refuse:
            with pytest.raises(v.VoxError) as exc:
                await run_app
            assert type(exc.value.__cause__) is PermissionError, "refused session"
        else:
            await run_app
        assert seen == ["/rtc", "gateway.error" if refuse else "gateway.ready"], (
            f"refuse={refuse}"
        )
        assert ("session_update" in s.commands) == (not refuse), f"refuse={refuse}"

    asyncio.run(run(check))


@pytest.mark.parametrize(
    ("event", "name"),
    [
        (p.ConversationSessionCreated(sample_rate=24000), "session.created"),
        (p.ConversationSpeechStarted(), "input_audio_buffer.speech_started"),
        (p.ConversationSpeechStopped(), "input_audio_buffer.speech_stopped"),
        (
            p.ConversationTranscriptDelta(),
            "conversation.item.input_audio_transcription.delta",
        ),
        (
            v.TranscriptDone("hello", "en", 1, 2, None, [], None, None),
            "conversation.item.input_audio_transcription.completed",
        ),
        (v.StateChanged(v.State.THINKING, v.State.LISTENING), "turn.state_changed"),
        (v.Error(v.ErrorCode.COMMAND_FAILED, "invalid", True, ""), "error"),
        (p.ConversationTurnPreview(), "turn.preview"),
        (p.ConversationTurnPreviewRevoked(), "turn.preview.revoked"),
        (p.ConversationTurnEouPredicted(), "turn.eou.predicted"),
        (p.ConversationResponseCreated(), "response.created"),
        (p.ConversationResponseCommitted(), "response.committed"),
        (p.ConversationResponseDone(), "response.done"),
        (p.ConversationResponseCancelled(), "response.cancelled"),
        (p.ConversationResponseSpokenText(), "response.spoken_text.resolved"),
        (p.ConversationAudioClear(), "response.audio.clear"),
        (p.ConversationAudioSuspend(), "response.audio.suspend"),
        (p.ConversationAudioResume(), "response.audio.resume"),
        (p.ConversationInterruptionDetected(), "interruption.detected"),
        (p.ConversationInterruptionFalsePositive(), "interruption.false_positive"),
    ],
)
def test_browser_projection(event, name):
    from eleven_vox.browser import conversation_frame

    frame = conversation_frame(event, "owner")
    assert frame["type"] == name, f"input {event!r}"
    data = frame["data"]
    assert data["session_id"] == "owner", name
    assert None not in data.values(), name
    if name == "session.created":
        assert data["session"]["output_sample_rate"] == 24000, name
    if isinstance(event, v.TranscriptDone):
        assert (data["transcript"], data["start_ms"], data["end_ms"]) == (
            "hello",
            1,
            2,
        ), name
    if name == "error":
        assert "generation_id" not in data, name
    if name == "response.audio.clear":
        assert "reason" not in data, name


def test_wire_validation_and_no_audio():
    from eleven_vox.gateway import _Relay

    async def check():
        async def send(frame):
            pytest.fail(f"audio or malformed wire event: got {frame} want no frame")

        relay = _Relay(SimpleNamespace(session_id="test"), send, None)
        await relay.forward(p.ConversationAudioDelta(audio=b"raw"))
        with pytest.raises(v.Protocol):
            await relay.forward(p.RtcWireEvent(payload_json="{"))

    asyncio.run(check())


def test_public_refusal():
    async def check(client, server):
        incoming = asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        output = []

        async def send(frame):
            output.append(frame)

        async def refuse(scope, call):
            raise v.SessionRefusal("account paused")

        await v.Gateway(client, on_session=refuse)(
            {"type": "websocket"}, incoming.get, send
        )
        assert output[-1]["reason"] == "account paused", (
            "hook account paused: want browser close reason"
        )
        assert server.inputs[-1].close.reason == "account paused", (
            "hook account paused: want RTC close reason"
        )

    asyncio.run(run(check))
