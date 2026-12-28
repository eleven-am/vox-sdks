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


def test_directory_trust_store(monkeypatch):
    import ssl

    monkeypatch.setattr(ssl.SSLContext, "get_ca_certs", lambda *a, **kw: [])

    async def open_secure():
        async with Client("https://localhost"):
            pass

    asyncio.run(open_secure())
