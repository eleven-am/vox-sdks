"""Versioned speech-context decoding."""

from dataclasses import dataclass
from google.protobuf.json_format import MessageToDict
from .errors import Protocol


@dataclass(frozen=True)
class Span:
    """A detected sound, vocalization or emotion interval."""

    label: str
    start_ms: int
    end_ms: int
    score: float | None = None


@dataclass(frozen=True)
class SpeechContext:
    """Version two speech context with absent tracks preserved."""

    schema_version: int
    status: str
    emotions: list[Span] | None = None
    vocal: list[Span] | None = None
    sounds: list[Span] | None = None
    unavailable: list[str] | None = None


def context_of(msg):
    """Decode optional context without inventing missing tracks."""
    if not msg.HasField("speech_context"):
        return None
    try:
        return _parse_context(MessageToDict(msg.speech_context))
    except (KeyError, ValueError, TypeError, OverflowError):
        raise Protocol("malformed speech context") from None


def _parse_context(data):
    unavailable = data.get("unavailable")
    if unavailable is not None and (
        not isinstance(unavailable, list)
        or not all(isinstance(x, str) for x in unavailable)
    ):
        raise Protocol("invalid unavailable tracks")
    if not isinstance(data.get("status"), str):
        raise Protocol("invalid speech context status")
    if data.get("schema_version") != 2:
        raise Protocol("expected speech context v2")

    def track(key):
        if data.get(key) is None:
            return None
        return [
            Span(v["label"], int(v["start_ms"]), int(v["end_ms"]), v.get("score"))
            for v in data[key]
        ]

    return SpeechContext(
        2,
        data["status"],
        track("emotions"),
        track("vocal"),
        track("sounds"),
        data.get("unavailable"),
    )
