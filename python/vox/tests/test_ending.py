import asyncio
import pytest
import grpc
import eleven_vox as v
from eleven_vox import vox_pb2 as p
from fake import run


async def cancel_audio(client, server):
    audio = client.synthesize("stall")
    await anext(audio)
    await client.close()
    with pytest.raises(v.Closed):
        await anext(audio)


async def cancel_transcription(client, server):
    handle = await client.stream_transcription(v.StreamConfig())
    await client.close()
    with pytest.raises(v.Closed):
        await anext(handle.events)


async def server_failure(client, server):
    call = await client.converse(v.SessionConfig(voice="abort"))
    with pytest.raises(v.Rpc) as exc:
        async for _ in call.events():
            pass
    assert exc.value.code == grpc.StatusCode.UNAVAILABLE, (
        "voice abort: want UNAVAILABLE"
    )


async def unknown(client, server):
    call = await client.converse(v.SessionConfig(voice="future"))
    assert [type(x) async for x in call.events()] == [
        p.ConversationSessionCreated,
        p.ConversationSpeechStarted,
    ], "unknown oneof between known events"


async def opening(client, server):
    with pytest.raises(v.CommandRejected) as refused:
        await client.attach_rtc("denied")
    assert refused.value.code is v.ErrorCode.COMMAND_FAILED, (
        "session denied: want COMMAND_FAILED"
    )
    with pytest.raises(v.CommandRejected, match="bad model"):
        await client.stream_transcription(v.StreamConfig(model="invalid"))


@pytest.mark.parametrize(
    "check", [cancel_audio, cancel_transcription, server_failure, unknown, opening]
)
def test_end(check):
    asyncio.run(run(check))


class SilentStream:
    def __init__(self, count):
        self.count = count
        self.stopped = asyncio.Event()

    async def read(self):
        if self.count:
            self.count -= 1
            return p.ConverseServerMessage(speech_started={})
        await self.stopped.wait()
        return grpc.aio.EOF

    def cancel(self):
        self.stopped.set()

    def cancelled(self):
        return self.stopped.is_set()

    def done(self):
        return self.cancelled()

    async def done_writing(self):
        pass


def test_backlog_limit():
    async def check():
        call = v.Conversation(SilentStream(4096), p.ConversationSessionCreated())
        await asyncio.sleep(0)
        count = 0
        with pytest.raises(v.Closed, match="event consumer stalled"):
            async for _ in call.events():
                count += 1
        assert count == 4096, "4097 events including SessionCreated"
        await call.close()
        await call.close()

    asyncio.run(check())


def test_close_deadline(monkeypatch):
    from eleven_vox import calls

    monkeypatch.setattr(calls, "_CLOSE_TIMEOUT", 0.01)

    async def check():
        stream = SilentStream(0)
        call = v.Conversation(stream, p.ConversationSessionCreated())
        await call.close()
        assert stream.cancelled(), "silent server must be cancelled"
        await call.close()

    asyncio.run(check())
