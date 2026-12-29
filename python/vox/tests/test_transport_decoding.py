import asyncio
from contextlib import asynccontextmanager

import grpc
import pytest

import eleven_vox as v
from eleven_vox import vox_pb2 as p


async def _bad_wire_text(requests, context):
    await anext(requests)
    yield p.StreamOutput(ready={}).SerializeToString()
    frame = p.StreamOutput(transcript={"text": "x"}).SerializeToString()
    yield frame.replace(b"x", b"\xff")


@asynccontextmanager
async def _invalid_response_client(name, method, handler):
    server = grpc.aio.server()
    service = grpc.method_handlers_generic_handler(name, {method: handler})
    server.add_generic_rpc_handlers((service,))
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    try:
        async with asyncio.timeout(5), v.Client(f"http://127.0.0.1:{port}") as client:
            yield client
    finally:
        await server.stop(0)


async def _read_bad_wire_text():
    handler = grpc.stream_stream_rpc_method_handler(_bad_wire_text)
    async with _invalid_response_client(
        "vox.StreamingService", "StreamTranscribe", handler
    ) as client:
        stream = await client.stream_transcription(v.StreamConfig())
        with pytest.raises(v.Protocol, match="undecodable"):
            await anext(stream.events)


def test_undecodable_message_raises_protocol():
    asyncio.run(_read_bad_wire_text())


async def _bad_unary_text(request, context):
    return p.TranscribeResponse(text="x").SerializeToString().replace(b"x", b"\xff")


async def _read_bad_unary_text():
    handler = grpc.unary_unary_rpc_method_handler(_bad_unary_text)
    async with _invalid_response_client(
        "vox.TranscriptionService", "Transcribe", handler
    ) as client:
        with pytest.raises(v.Protocol, match="undecodable"):
            await client.transcribe(b"audio")


def test_undecodable_unary_message_raises_protocol():
    asyncio.run(_read_bad_unary_text())
