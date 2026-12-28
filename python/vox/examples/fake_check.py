"""Exercise the public client against a loopback-only fake Vox service."""

import asyncio
import grpc
from eleven_vox import Client, vox_pb2, vox_pb2_grpc


class LocalHealth(vox_pb2_grpc.HealthServiceServicer):
    """Serve the health check without contacting a remote Vox."""

    async def Health(self, _request, _context):
        """Return a deterministic result for the SDK example."""
        return vox_pb2.HealthResponse(status="ok")


async def main():
    """Connect to a temporary gRPC server and verify the response."""
    server = grpc.aio.server()
    vox_pb2_grpc.add_HealthServiceServicer_to_server(LocalHealth(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    try:
        async with Client(f"http://127.0.0.1:{port}") as client:
            response = await client.health()
            if response.status != "ok":
                raise RuntimeError(f"health returned {response.status}, expected ok")
            print("Local Vox health passed")
    finally:
        await server.stop(0)


asyncio.run(main())
