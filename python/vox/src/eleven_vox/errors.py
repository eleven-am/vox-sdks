"""Failures outside the conversation event stream."""

import grpc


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


class CommandRejected(VoxError):
    """Vox declined the initial stream command before returning a handle."""

    def __init__(self, code: str, message: str, recoverable: bool = False):
        self.recoverable = recoverable
        self.code = code
        self.message = message
        super().__init__(code, message)
