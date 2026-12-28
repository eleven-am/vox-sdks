"""Failures outside the conversation event stream."""

import grpc
from enum import StrEnum


class OpenEnum(StrEnum):
    """Preserve unknown values from newer Vox servers without losing their text."""

    @classmethod
    def _missing_(cls, value):
        member = str.__new__(cls, value)
        member._name_ = "UNKNOWN"
        member._value_ = value
        return member


class ErrorCode(OpenEnum):
    """Conversation failure categories with forward-compatible string values."""

    TURN_STATE = "response_rejected_turn_state"
    USER_SPEECH = "response_rejected_user_speech"
    STALE = "response_stale_generation"
    ACTIVE = "response_already_active"
    RESPONSE_FAILED = "response_failed"
    COMMAND_INVALID = "command_invalid"
    COMMAND_FAILED = "command_failed"
    SESSION_FAILED = "session_failed"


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
    """A bounded wait expired. Cancel generation_id if a response may have started."""

    def __init__(self, what: str, generation_id: str | None = None):
        self.what = what
        self.generation_id = generation_id
        super().__init__(what)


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
        self.code = ErrorCode(code)
        self.message = message
        super().__init__(self.code, message)
