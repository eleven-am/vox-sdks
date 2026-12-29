import asyncio

import grpc
import pytest

import eleven_vox as v
from fake import run


@pytest.mark.parametrize("name", ["MP3", "OPUS"])
def test_encoded_passes_bytes_and_options(name):
    async def check(c, s):
        fmt = v.EncodedFormat[name]
        data = await c.synthesize_file("hi", fmt, voice="v", params={"x": 1})
        assert data == b"\xff\x00B"
        assert s.inputs[-1].voice == "v"
        assert s.inputs[-1].format == fmt.value
        chunks = [chunk async for chunk in c.synthesize_encoded("hi", fmt)]
        assert [x.is_final for x in chunks] == [False, True]
        assert chunks[0].sample_rate == 24000

    asyncio.run(run(check))


@pytest.mark.parametrize("text", ["old", "wrong", "missing", "extra"])
def test_encoded_rejects_bad_stream(text):
    async def check(c, s):
        with pytest.raises(v.Protocol):
            await c.synthesize_file(text, v.EncodedFormat.MP3)

    asyncio.run(run(check))


def test_late_status_suppresses_final_and_file():
    async def check(c, s):
        stream = c.synthesize_encoded("late", v.EncodedFormat.MP3)
        assert not (await anext(stream)).is_final
        with pytest.raises(v.Rpc) as failure:
            await anext(stream)
        assert failure.value.code == grpc.StatusCode.UNAVAILABLE
        with pytest.raises(v.Rpc):
            await c.synthesize_file("late", v.EncodedFormat.MP3)

    asyncio.run(run(check))
