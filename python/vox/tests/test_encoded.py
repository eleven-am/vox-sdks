import asyncio

import grpc
import pytest

import eleven_vox as v
from fake import run


@pytest.mark.parametrize("fmt", list(v.EncodedFormat))
def test_file_joins_chunks_in_order(fmt):
    async def check(c, s):
        assert await c.synthesize_file("hi", fmt) == b"\xff\x00B"

    asyncio.run(run(check))


@pytest.mark.parametrize("fmt", list(v.EncodedFormat))
def test_request_carries_format_and_options(fmt):
    async def check(c, s):
        await c.synthesize_file("hi", fmt, voice="v", params={"x": 1})
        request = s.inputs[-1]
        assert (request.format, request.voice, request.params["x"]) == (
            fmt.value,
            "v",
            1,
        )

    asyncio.run(run(check))


def test_stream_marks_only_last_chunk_final():
    async def check(c, s):
        chunks = [
            chunk async for chunk in c.synthesize_encoded("hi", v.EncodedFormat.MP3)
        ]
        assert [x.is_final for x in chunks] == [False, True]

    asyncio.run(run(check))


def test_stream_reports_sample_rate_in_hz():
    async def check(c, s):
        rates = [
            x.sample_rate
            async for x in c.synthesize_encoded("hi", v.EncodedFormat.OPUS)
        ]
        assert rates == [24000, 24000]

    asyncio.run(run(check))


@pytest.mark.parametrize("text", ["old", "swap"])
def test_wrong_first_echo_fails_before_any_bytes(text):
    async def check(c, s):
        stream = c.synthesize_encoded(text, v.EncodedFormat.MP3)
        with pytest.raises(v.Protocol):
            await anext(stream)

    asyncio.run(run(check))


@pytest.mark.parametrize("text", ["empty", "wrong", "missing", "extra"])
def test_encoded_rejects_bad_stream(text):
    async def check(c, s):
        with pytest.raises(v.Protocol):
            await c.synthesize_file(text, v.EncodedFormat.MP3)

    asyncio.run(run(check))


def test_invalid_format_raises_value_error_before_rpc():
    async def check(c, s):
        with pytest.raises(ValueError):
            await c.synthesize_file("hi", "mp3")
        assert not s.inputs

    asyncio.run(run(check))


def test_late_status_raises_rpc_after_audio():
    async def check(c, s):
        stream = c.synthesize_encoded("late", v.EncodedFormat.MP3)
        assert not (await anext(stream)).is_final
        with pytest.raises(v.Rpc) as failure:
            await anext(stream)
        assert failure.value.code == grpc.StatusCode.UNAVAILABLE

    asyncio.run(run(check))


def test_late_status_returns_no_file():
    async def check(c, s):
        with pytest.raises(v.Rpc) as failure:
            await c.synthesize_file("late", v.EncodedFormat.MP3)
        assert failure.value.code == grpc.StatusCode.UNAVAILABLE

    asyncio.run(run(check))
