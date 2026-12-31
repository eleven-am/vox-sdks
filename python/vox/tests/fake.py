import struct
import asyncio

import grpc

import eleven_vox as v
from eleven_vox import vox_pb2 as p, vox_pb2_grpc as g


UNKNOWN_FORMAT = 99
FIRST_ECHO = {"old": p.SPEECH_FORMAT_PCM, "swap": p.SPEECH_FORMAT_OPUS}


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
        if r.format:
            self.inputs.append(r)
            if r.input == "empty":
                return
            yield p.AudioChunk(
                audio=b"\xff\x00",
                sample_rate=24000,
                format=FIRST_ECHO.get(r.input, r.format),
            )
            if r.input == "missing":
                return
            last = p.AudioChunk(
                audio=b"B",
                sample_rate=24000,
                format=UNKNOWN_FORMAT if r.input == "wrong" else r.format,
                is_final=True,
            )
            yield last
            if r.input == "extra":
                yield last
            if r.input == "late":
                await c.abort(grpc.StatusCode.UNAVAILABLE, "interrupted")
            return
        if r.input == "stall":
            yield p.AudioChunk(audio=bytes(4), sample_rate=16000)
            await asyncio.Event().wait()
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
            if key == "config" and msg.config.model == "invalid":
                yield p.StreamOutput(error={"message": "bad model"})
                return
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
                async for reply in self.opening(msg, c):
                    yield reply
                if msg.session_update.voice in {"bad", "end", "future"}:
                    return
            elif (
                key == "response_start"
                and msg.response_start.generation_id != "timeout"
            ):
                yield self.start_reply(msg.response_start)

    async def opening(self, msg, c):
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
        if msg.session_update.voice == "abort":
            await c.abort(grpc.StatusCode.UNAVAILABLE, "busy")
        if msg.session_update.voice == "future":
            yield p.ConverseServerMessage()
            yield p.ConverseServerMessage(speech_started={"timestamp_ms": 1})
            return
        if msg.session_update.voice == "end":
            return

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
            if key == "attach" and msg.attach.session_id == "denied":
                yield p.RtcControlServerMessage(
                    error={"code": "command_failed", "message": "owner only"}
                )
                return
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
