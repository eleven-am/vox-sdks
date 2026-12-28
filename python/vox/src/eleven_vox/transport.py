"""Connection and error boundary shared by all Vox RPCs."""

import asyncio
from weakref import WeakSet
import ipaddress
import ssl
from collections.abc import Callable, Awaitable
from typing import Any
from urllib.parse import urlsplit

import grpc
from .errors import (
    InvalidToken,
    TokenUnavailable,
    Protocol,
    Closed,
    Rpc,
    Timeout,
    CommandRejected,
)

TokenSource = Callable[[], Awaitable[str]]


"""Resolve a fresh raw token before each RPC."""

MAX_TRANSCRIBE_BYTES = 64 << 20
_MESSAGE_LIMIT = MAX_TRANSCRIBE_BYTES + (1 << 20)
_ASCII_FIRST = 33
_ASCII_LAST = 126


def _local(host: str) -> bool:
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def _channel(url):
    if (
        not url.hostname
        or url.username is not None
        or url.path not in ("", "/")
        or url.query
        or url.fragment
    ):
        raise Protocol("expected a Vox origin")
    options = [
        ("grpc.max_send_message_length", _MESSAGE_LIMIT),
        ("grpc.max_receive_message_length", _MESSAGE_LIMIT),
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
    if not roots:
        raise ValueError("no system CA certificates loaded for Vox TLS")
    pem = "".join(map(ssl.DER_cert_to_PEM_cert, roots)).encode()
    return grpc.aio.secure_channel(
        target, grpc.ssl_channel_credentials(pem), options=options
    )


class Transport:
    """Resolves credentials at invocation time without retaining them on the client."""

    def __init__(self, endpoint: str, source: TokenSource | None):
        url = urlsplit(endpoint)
        if source is None and not _local(url.hostname or ""):
            raise ValueError("missing token source for remote Vox")
        self.channel = _channel(url)
        self._source = source
        self._streams: WeakSet[_Stream] = WeakSet()
        self._closed = False

    async def close(self):
        """Mark live streams interrupted before closing the shared channel."""
        self._closed = True
        for stream in list(self._streams):
            stream.cancel()
        await self.channel.close()

    async def open(self, method, request=None):
        """Start one unary or streaming RPC after validating its token."""
        token = await self._token() if self._source is not None else ""
        if self._closed:
            raise Closed("channel closed")
        metadata = (("authorization", f"Bearer {token}"),) if token else ()
        stream = _Stream(method(request, metadata=metadata), token)
        self._streams.add(stream)
        return stream

    async def _token(self):
        assert self._source is not None
        try:
            token = await self._source()
        except Exception as exc:
            raise TokenUnavailable(exc) from None
        if (
            not isinstance(token, str)
            or not token
            or not all(_ASCII_FIRST <= ord(c) <= _ASCII_LAST for c in token)
        ):
            raise InvalidToken("invalid token")
        return token

    async def unary(self, method, request):
        """Await the single response for a request."""
        stream = await self.open(method, request)
        return await stream.result()


class _Stream:
    def __init__(self, call, token):
        self._call = call
        self._token = token

    def result(self):
        return checked(self._call, self._token)

    async def handshake(self, first, expected, timeout):
        try:
            async with asyncio.timeout(timeout):
                await self.write(first)
                msg = await self.read()
                if msg is grpc.aio.EOF:
                    raise Closed()
                if msg.WhichOneof("msg") == "error":
                    error = msg.error
                    raise CommandRejected(
                        _redact(getattr(error, "code", ""), self._token),
                        _redact(error.message, self._token),
                    )
                if not msg.HasField(expected):
                    raise Protocol(f"expected {expected}")
                return msg
        except TimeoutError:
            self.cancel()
            raise Timeout(expected) from None
        except BaseException:
            self.cancel()
            raise

    def cancelled(self):
        return self._call.cancelled()

    def read(self):
        return checked(self._call.read(), self._token)

    def write(self, frame):
        return checked(self._call.write(frame), self._token)

    def done_writing(self):
        return checked(self._call.done_writing(), self._token)

    def cancel(self):
        return self._call.cancel()

    def done(self):
        return self._call.done()


def _redact(message, token):
    return message.replace(token, "[redacted]") if token else message


async def checked(operation: Awaitable[Any], token: str) -> Any:
    """Translate transport failures without echoing server-supplied credentials."""
    try:
        return await operation
    except grpc.aio.AioRpcError as exc:
        message = exc.details() or exc.code().name
        raise Rpc(exc.code(), _redact(message, token)) from None
    except asyncio.InvalidStateError:
        raise Closed() from None
