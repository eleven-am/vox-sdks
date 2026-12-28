"""Connection and error boundary shared by all Vox RPCs."""

import asyncio
import ipaddress
import ssl
from collections.abc import Callable, Awaitable
from typing import Any
from urllib.parse import urlsplit

import grpc

TokenSource = Callable[[], Awaitable[str]]


class VoxError(Exception):
    """Base for Vox failures outside conversation events."""


class TokenUnavailable(VoxError):
    """The token provider failed. Inspect cause for the original exception."""

    def __init__(self, cause: Exception):
        self.cause = cause
        super().__init__("token unavailable")


class InvalidToken(VoxError):
    """The provider returned an empty token or a character outside visible ASCII."""


class Protocol(VoxError):
    """The request or server response violates the Vox contract."""


class Closed(VoxError):
    """The stream no longer accepts commands."""


class Timeout(VoxError):
    """A bounded wait for a server event expired."""


class Rpc(VoxError):
    """A gRPC failure with its status and sanitized message."""

    def __init__(self, code: grpc.StatusCode, message: str):
        self.code = code
        self.message = message
        super().__init__(code.name, message)


def _local(host: str) -> bool:
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def _channel(endpoint: str, anonymous: bool):
    url = urlsplit(endpoint)
    if (
        not url.hostname
        or url.username is not None
        or url.path not in ("", "/")
        or url.query
        or url.fragment
    ):
        raise Protocol("expected a Vox origin")
    if anonymous and not _local(url.hostname):
        raise Protocol("missing token source for remote Vox")
    options = [
        ("grpc.max_send_message_length", 65 << 20),
        ("grpc.max_receive_message_length", 65 << 20),
    ]
    target = (
        url.netloc
        if url.port
        else f"{url.netloc}:{443 if url.scheme == 'https' else 80}"
    )
    if url.scheme == "http":
        return grpc.aio.insecure_channel(target, options=options)
    if url.scheme != "https":
        raise Protocol("expected http or https")
    roots = ssl.create_default_context().get_ca_certs(binary_form=True)
    pem = "".join(map(ssl.DER_cert_to_PEM_cert, roots)).encode()
    return grpc.aio.secure_channel(
        target, grpc.ssl_channel_credentials(pem), options=options
    )


class Transport:
    """Resolves credentials at invocation time without retaining them on the client."""

    def __init__(self, endpoint: str, source: TokenSource | None):
        self.channel = _channel(endpoint, source is None)
        self._source = source

    async def open(self, method, request=None):
        """Start one unary or streaming RPC after validating its token."""
        if self._source is None:
            return _Stream(method(request), "")
        try:
            token = await self._source()
        except Exception as exc:
            raise TokenUnavailable(exc) from None
        if (
            not isinstance(token, str)
            or not token
            or not all(33 <= ord(c) <= 126 for c in token)
        ):
            raise InvalidToken("invalid token")
        return _Stream(
            method(request, metadata=(("authorization", f"Bearer {token}"),)), token
        )

    async def unary(self, method, request):
        """Await the single response for a request."""
        stream = await self.open(method, request)
        return await checked(stream.call, stream.token)


class _Stream:
    def __init__(self, call, token):
        self.call = call
        self.token = token

    def read(self):
        return checked(self.call.read(), self.token)

    def write(self, frame):
        return checked(self.call.write(frame), self.token)

    def done_writing(self):
        return checked(self.call.done_writing(), self.token)

    def cancel(self):
        return self.call.cancel()

    def done(self):
        return self.call.done()


async def checked(operation: Awaitable[Any], token: str) -> Any:
    """Translate transport failures without echoing server-supplied credentials."""
    try:
        return await operation
    except grpc.aio.AioRpcError as exc:
        message = exc.details() or exc.code().name
        raise Rpc(
            exc.code(), message.replace(token, "[redacted]") if token else message
        ) from None
    except asyncio.InvalidStateError:
        raise Closed() from None
