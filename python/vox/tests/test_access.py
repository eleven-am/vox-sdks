import asyncio
import grpc
import pytest
from eleven_vox import Client, InvalidToken, TokenUnavailable
from eleven_vox import vox_pb2 as p, vox_pb2_grpc as g


class Health(g.HealthServiceServicer):
    count = 0

    async def Health(self, request, context):
        self.count += 1
        return p.HealthResponse(
            status=dict(context.invocation_metadata()).get("authorization", "open")
        )


def test_credentials():
    asyncio.run(check_credentials())


async def check_credentials():
    server = grpc.aio.server()
    health = Health()
    g.add_HealthServiceServicer_to_server(health, server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    tokens = iter(["one", "two", "", "a b", "a\n", "é"])

    async def source():
        return next(tokens)

    endpoint = f"http://127.0.0.1:{port}"
    try:
        async with Client(endpoint) as c:
            assert (await c.health()).status == "open", "input: check_credentials"
        async with Client(endpoint, source) as c:
            for value in ["one", "two"]:
                assert (await c.health()).status == f"Bearer {value}", (
                    "input: check_credentials"
                )
            for _ in range(4):
                with pytest.raises(InvalidToken):
                    await c.health()
            with pytest.raises(TokenUnavailable) as failure:
                await c.health()
            assert isinstance(failure.value.cause, RuntimeError), (
                "input: check_credentials"
            )
            assert health.count == 3, (
                f"invalid credentials: got {health.count} requests, want 3 valid requests only"
            )
    finally:
        await server.stop(0)


def test_directory_trust_store(monkeypatch, tmp_path):
    import ssl
    from eleven_vox.transport import _system_roots

    paths = ssl.get_default_verify_paths()._replace(cafile=None, capath=str(tmp_path))
    monkeypatch.setattr(ssl, "get_default_verify_paths", lambda: paths)
    monkeypatch.setattr(ssl.SSLContext, "get_ca_certs", lambda *a, **kw: [])
    with pytest.raises(RuntimeError, match="no system CA"):
        _system_roots()
    (tmp_path / "a1234567.0").write_bytes(b"fixture")
    (tmp_path / "not-a-certificate").write_bytes(b"ignore")
    assert _system_roots() == b"fixture", "capath with one hashed certificate"


def test_invalid_endpoint():
    with pytest.raises(ValueError):
        Client("ftp://localhost")


def test_oversize_is_an_argument_error():
    class Oversize(bytes):
        def __len__(self):
            return 64 * 1024 * 1024 + 1

    async def check():
        async with Client("http://localhost") as client:
            with pytest.raises(ValueError, match="/v1/audio/transcriptions"):
                await client.transcribe(Oversize())

    asyncio.run(check())
