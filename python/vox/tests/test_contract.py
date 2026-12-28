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
        assert (r.input, r.voice, r.params["x"]) == ("hi", "v", 1)
        yield p.AudioChunk(audio=struct.pack("<3f", -2, -0.5, 0), sample_rate=24000)
        yield p.AudioChunk(
            audio=struct.pack("<2f", 0.5, 2), sample_rate=24000, is_final=True
        )

    async def ListVoices(self, r, c):
        self.auth(c)
        return p.ListVoicesResponse(voices=[{"model": r.model}])

    async def CreateVoice(self, r, c):
        self.auth(c)
        return p.CreateVoiceResponse(voice={"name": r.name, "language": r.language})

    async def DeleteVoice(self, r, c):
        self.auth(c)
        return p.DeleteVoiceResponse(id=r.id, deleted=True)

    async def StreamTranscribe(self, requests, c):
        self.auth(c)
        async for msg in requests:
            key = msg.WhichOneof("msg")
            self.commands.append(key)
            if key == "config":
                yield p.StreamOutput(ready={})
            if key == "end_of_stream":
                yield p.StreamOutput(transcript={"text": "end"})

    async def CreateSession(self, r, c):
        self.auth(c)
        return p.RtcSessionBootstrap(session_id="test", attach_ttl_seconds=10)

    async def Converse(self, requests, c):
        self.auth(c)
        async for msg in requests:
            key = msg.WhichOneof("msg")
            self.commands.append(key)
            if key == "session_update":
                yield p.ConverseServerMessage(session_created={})
            if key == "response_start":
                start = msg.response_start
                if start.generation_id == "timeout":
                    continue
                if start.generation_id == "reject":
                    yield p.ConverseServerMessage(
                        error={"generation_id": "reject", "code": "response_failed"}
                    )
                else:
                    yield p.ConverseServerMessage(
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
            if key == "attach":
                yield p.RtcControlServerMessage(
                    attached={"session_id": msg.attach.session_id}
                )
            if key == "offer":
                yield p.RtcControlServerMessage(
                    browser_event={"event": "test", "payload_json": "[1]"}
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
                assert fake.headers == tokens
    finally:
        await server.stop(0)


async def speech(c, s):
    assert (await c.health()).status == "ok"
    assert (await c.list_models()).models[0].name == "voice"
    assert (await c.show_model("m")).name == "m"
    assert (await c.list_voices("m")).voices[0].model == "m"
    assert (await c.create_voice("A", b"a", language="it")).voice.language == "it"
    assert (await c.delete_voice("v")).id == "v"
    t = await c.transcribe(b"abc", model="model", language="es")
    assert (t.text, t.language, t.model, hasattr(t, "topics")) == (
        "abc",
        "es",
        "model",
        False,
    )
    assert await c.synthesize_all("hi", voice="v", params={"x": 1}) == (
        struct.pack("<5h", -32767, -16384, 0, 16384, 32767),
        24000,
    )
    writer, events = await c.stream_transcription(v.StreamConfig(sample_rate=16000))
    await writer.send_pcm(b"00")
    await writer.send_opus(b"x", 48000, 1)
    await writer.send_encoded(b"y", "wav")
    await writer.finish()
    assert [e.text async for e in events] == ["end"]
    assert s.commands == [
        "config",
        "audio",
        "opus_frame",
        "encoded_audio",
        "end_of_stream",
    ]


async def call(c, s):
    session = await c.converse(v.SessionConfig())
    await session.send_audio(b"00")
    ack = await session.start_response_and_wait(v.ResponseStart())
    assert isinstance(ack, v.Accepted) and ack.generation_id
    rejection = await session.supersede_response_and_wait(
        ack.generation_id, v.ResponseStart(generation_id="reject")
    )
    assert isinstance(rejection, v.Rejected) and rejection.generation_id == "reject"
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
    ]
    with pytest.raises(v.Closed):
        await session.commit()
    assert s.commands[-2:] == ["response_delta", "response_commit"]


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
    assert received == [[1]]
    assert output[0]["data"]["session"]["sessionId"] == "test"
    assert output[1]["type"] == "gateway.error"
    assert output[2] == {
        "type": "browser.event",
        "data": {"event": "test", "payload": [1]},
    }
    assert output[3]["id"] == "req" and output[3]["data"]["answer"]["sdp"] == "abc"
    assert output[4]["data"] == {"candidate": None, "generation": 2}
    assert s.commands == ["attach", "offer", "candidates_complete", "close"]


@pytest.mark.parametrize("check", [speech, call, relay])
def test_contract(check):
    asyncio.run(run(check))


def test_incomplete_sample():
    from eleven_vox.audio import pcm16

    with pytest.raises(v.Protocol, match="float32"):
        pcm16(b"abc")
