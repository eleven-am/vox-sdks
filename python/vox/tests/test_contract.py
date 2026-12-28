import struct
import asyncio
import json
import pytest
import eleven_vox as v
from eleven_vox import vox_pb2 as p
from fake import run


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
    with pytest.raises(v.Timeout, match="response start") as deadline:
        await session.start_response_and_wait(
            v.ResponseStart(generation_id="timeout"), 0.05
        )
    assert deadline.value.generation_id == "timeout", "timed-out start"
    result = await session.speak_text("hello")
    assert type(result) is v.Accepted, f"hello: got {result!r} want Accepted"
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


@pytest.mark.parametrize("check", [speech, call])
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
