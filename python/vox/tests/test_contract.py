import struct
import asyncio
import json
import grpc
import pytest
import eleven_vox as v
from eleven_vox import vox_pb2 as p, vox_pb2_grpc as g


class Server(
    g.HealthServiceServicer,
    g.ModelServiceServicer,
    g.TranscriptionServiceServicer,
    g.SynthesisServiceServicer,
    g.StreamingServiceServicer,
    g.ConversationServiceServicer,
    g.RtcServiceServicer,
):
    def __init__(self):
        self.headers = []
        self.commands = []
        self.inputs = []

    def auth(self, c):
        self.headers.append(dict(c.invocation_metadata()).get("authorization"))

    async def Health(self, r, c):
        self.auth(c)
        return p.HealthResponse(status="ok")

    async def List(self, r, c):
        self.auth(c)
        return p.ListModelsResponse(models=[{"name": "voice"}])

    async def Show(self, r, c):
        self.auth(c)
        return p.ShowResponse(name=r.name)

    async def Transcribe(self, r, c):
        self.auth(c)
        return p.TranscribeResponse(
            text=r.audio.decode(), model=r.model, language=r.language, topics=["hidden"]
        )

    async def Synthesize(self, r, c):
        self.auth(c)
        assert (r.input, r.voice, r.params["x"]) == ("hi", "v", 1), "input: Synthesize"
        yield p.AudioChunk(audio=struct.pack("<3f", -2, -0.5, 0), sample_rate=24000)
        yield p.AudioChunk(
            audio=struct.pack("<2f", 0.5, 2), sample_rate=24000, is_final=True
        )

    async def ListVoices(self, r, c):
        self.auth(c)
        return p.ListVoicesResponse(voices=[{"model": r.model}])

    async def CreateVoice(self, r, c):
        self.auth(c)
        self.voice = r
        return p.CreateVoiceResponse(voice={"name": r.name, "language": r.language})

    async def DeleteVoice(self, r, c):
        self.auth(c)
        return p.DeleteVoiceResponse(id=r.id, deleted=True)

    async def StreamTranscribe(self, requests, c):
        self.auth(c)
        async for msg in requests:
            key = msg.WhichOneof("msg")
            self.commands.append(key)
            self.inputs.append(msg)
            if key == "config":
                yield p.StreamOutput(ready={})
            if key == "end_of_stream":
                yield p.StreamOutput(transcript={"text": "end"})

    async def CreateSession(self, r, c):
        self.auth(c)
        self.bootstrap = r
        return p.RtcSessionBootstrap(session_id="test", attach_ttl_seconds=10)

    async def Converse(self, requests, c):
        self.auth(c)
        async for msg in requests:
            key = msg.WhichOneof("msg")
            self.commands.append(key)
            self.inputs.append(msg)
            if key == "session_update":
                if msg.session_update.voice == "bad":
                    yield p.ConverseServerMessage(
                        error={
                            "code": "command_invalid",
                            "message": "unknown voice",
                            "recoverable": True,
                        }
                    )
                    return
                yield p.ConverseServerMessage(session_created={})
                if msg.session_update.voice == "end":
                    return
            if key == "response_start":
                if msg.response_start.generation_id != "timeout":
                    yield self.start_reply(msg.response_start)

    def start_reply(self, start):
        if start.generation_id == "reject":
            return p.ConverseServerMessage(
                error={"generation_id": "reject", "code": "response_failed"}
            )
        return p.ConverseServerMessage(
            response_created={
                "generation_id": start.generation_id,
                "response_id": "yes",
            }
        )

    async def Control(self, requests, c):
        self.auth(c)
        async for msg in requests:
            key = msg.WhichOneof("msg")
            self.commands.append(key)
            self.inputs.append(msg)
            if key == "attach":
                yield p.RtcControlServerMessage(
                    attached={"session_id": msg.attach.session_id}
                )
            if key == "offer":
                yield p.RtcControlServerMessage(
                    browser_event={"event": "test", "payload_json": "[1]"}
                )
                yield p.RtcControlServerMessage(
                    conversation={
                        "state_changed": {
                            "state": "thinking",
                            "previous_state": "listening",
                        }
                    }
                )
                yield p.RtcControlServerMessage(
                    answer={
                        "generation": msg.offer.generation,
                        "answer": {"type": "answer", "sdp": msg.offer.offer.sdp},
                    }
                )
            if key == "candidates_complete":
                yield p.RtcControlServerMessage(
                    candidates_complete=msg.candidates_complete
                )
            if key == "close":
                yield p.RtcControlServerMessage(closed={"reason": msg.close.reason})
                return


async def run(check):
    fake = Server()
    server = grpc.aio.server()
    for service in (
        "Health",
        "Model",
        "Transcription",
        "Synthesis",
        "Streaming",
        "Conversation",
        "Rtc",
    ):
        getattr(g, f"add_{service}ServiceServicer_to_server")(fake, server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    tokens = []

    async def source():
        token = str(len(tokens))
        tokens.append("Bearer " + token)
        return token

    try:
        async with asyncio.timeout(5):
            async with v.Client(f"http://127.0.0.1:{port}", source) as client:
                await check(client, fake)
                assert fake.headers == tokens, "input: run"
    finally:
        await server.stop(0)


async def speech(c, s):
    assert (await c.health()).status == "ok", "input: speech"
    assert (await c.list_models()).models[0].name == "voice", "input: speech"
    assert (await c.show_model("m")).name == "m", "input: speech"
    assert (await c.list_voices("m")).voices[0].model == "m", "input: speech"
    assert (
        await c.create_voice(
            "A", b"a", language="it", gender="test", reference_text="ref"
        )
    ).voice.language == "it", "input: speech"
    assert (s.voice.gender, s.voice.reference_text) == ("test", "ref"), "input: speech"
    assert (await c.delete_voice("v")).id == "v", "input: speech"
    t = await c.transcribe(b"abc", model="model", language="es")
    assert (t.text, t.language, t.model, hasattr(t, "topics")) == (
        "abc",
        "es",
        "model",
        False,
    ), "input: speech"
    assert await c.synthesize_all("hi", voice="v", params={"x": 1}) == (
        struct.pack("<5h", -32767, -16384, 0, 16384, 32767),
        24000,
    ), "input: speech"
    writer, events = await c.stream_transcription(v.StreamConfig(sample_rate=16000))
    await writer.send_pcm(b"00")
    await writer.send_opus(b"x", 48000, 1)
    await writer.send_encoded(b"y", "wav")
    await writer.finish()
    assert [e.text async for e in events] == ["end"], "input: speech"
    assert s.inputs[0].config.sample_rate == 16000, "input: speech"
    assert s.commands == [
        "config",
        "audio",
        "opus_frame",
        "encoded_audio",
        "end_of_stream",
    ], "input: speech"


async def call(c, s):
    session = await c.converse(v.SessionConfig())
    await session.send_audio(b"00")
    ack = await session.start_response_and_wait(v.ResponseStart())
    assert isinstance(ack, v.Accepted), "input: call"
    assert bool(ack.generation_id), "input: call"
    rejection = await session.supersede_response_and_wait(
        ack.generation_id, v.ResponseStart(generation_id="reject")
    )
    assert rejection == v.Rejected(v.ErrorCode.RESPONSE_FAILED, "", False, "reject"), (
        "input: call"
    )
    with pytest.raises(v.Timeout, match="response start"):
        await session.start_response_and_wait(
            v.ResponseStart(generation_id="timeout"), 0.05
        )
    await session.speak_text("hello")
    await session.close()
    assert [type(e) async for e in session.events()] == [
        p.ConversationSessionCreated,
        p.ConversationResponseCreated,
        v.Error,
        p.ConversationResponseCreated,
    ], "input: call"
    with pytest.raises(v.Closed):
        await session.commit()
    assert s.commands[0] == "session_update", "input: call"
    assert s.inputs[-2].response_delta.delta == "hello", "input: call"
    assert s.commands[-2:] == ["response_delta", "response_commit"], "input: call"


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
    assert s.bootstrap.browser_events, "input: relay"
    assert received == [[1]], "input: relay"
    assert output[0]["data"]["session"]["sessionId"] == "test", "input: relay"
    assert output[1]["type"] == "gateway.error", "input: relay"
    assert output[2] == {
        "type": "browser.event",
        "data": {"event": "test", "payload": [1]},
    }, "input: relay"
    assert output.pop(3)["type"] == "turn.state_changed", "input: relay"
    assert output[3]["id"] == "req", "input: relay"
    assert output[3]["data"]["answer"]["sdp"] == "abc", "input: relay"
    assert output[4]["data"] == {"candidate": None, "generation": 2}, "input: relay"
    assert s.commands == [
        "attach",
        "session_update",
        "offer",
        "candidates_complete",
        "close",
    ], "input: relay"


@pytest.mark.parametrize("check", [speech, call, relay])
def test_contract(check):
    asyncio.run(run(check))


def test_incomplete_sample():
    from eleven_vox.audio import pcm16

    with pytest.raises(v.Protocol, match="float32"):
        pcm16(b"abc")


async def shutdown(c, s):
    call = await c.converse(v.SessionConfig())
    await asyncio.sleep(0)
    await c.close()
    await call.close()
    with pytest.raises(v.Closed):
        async for _ in call.events():
            pass


async def peer_end(c, s):
    call = await c.converse(v.SessionConfig(voice="end"))
    assert [type(e) async for e in call.events()] == [p.ConversationSessionCreated], (
        "input: peer_end"
    )
    with pytest.raises(v.Closed):
        await call.commit()
    rtc = await c.attach_rtc("s")
    await rtc.close()
    assert [type(e) async for e in rtc.events()] == [
        p.RtcSessionAttached,
        p.RtcControlClosed,
    ], "input: peer_end"
    with pytest.raises(v.Closed):
        await rtc.commit()


async def rejection(c, s):
    with pytest.raises(v.CommandRejected) as exc:
        await c.converse(v.SessionConfig(voice="bad"))
    assert exc.value.recoverable, "bad voice: got terminal want recoverable"
    assert (exc.value.code, exc.value.message) == (
        "command_invalid",
        "unknown voice",
    ), "input: rejection"
    call = await c.converse(v.SessionConfig())
    result = await call.speak_text("no", v.ResponseStart(generation_id="reject"))
    assert isinstance(result, v.Rejected), "input: rejection"
    await call.close()


@pytest.mark.parametrize("check", [shutdown, peer_end, rejection])
def test_termination(check):
    asyncio.run(run(check))


async def rtc_commands(c, s):
    call = await c.attach_rtc("room")
    await call.configure(v.SessionConfig(language="es"))
    await call.cancel("old")
    await call.send_client_event("menu", {"n": 1})
    candidate = p.RtcIceCandidate(candidate="ice", sdp_mid="mid", generation=4)
    await call.send_candidate(candidate)
    await call.close()
    assert s.inputs[1].session_update.language == "es", "input: rtc_commands"
    assert s.inputs[2].response_cancel.generation_id == "old", "input: rtc_commands"
    assert s.inputs[3].client_event.event == "menu", "input: rtc_commands"
    assert json.loads(s.inputs[3].client_event.payload_json) == {"n": 1}, (
        "input: rtc_commands"
    )
    assert s.inputs[4].candidate == candidate, "input: rtc_commands"


def test_rtc_fields():
    asyncio.run(run(rtc_commands))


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

        app = v.Gateway(c, on_session_created=hook)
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
