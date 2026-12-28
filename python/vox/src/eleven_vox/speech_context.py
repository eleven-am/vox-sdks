"""Versioned speech-context decoding."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Span:
    """A detected sound, vocalization or emotion interval.

    Sound spans have a peak score between 0 and 1 inclusive.
    For emotions and vocalizations, score is None.
    """

    label: str
    start_ms: int
    end_ms: int
    score: float | None = None


@dataclass(frozen=True)
class SpeechContext:
    """Version two speech context with absent tracks preserved.

    The transcript is delivered with speech_context set to None when enrichment
    is absent, malformed or unsupported.
    """

    schema_version: int
    status: str
    emotions: list[Span] | None = None
    vocal: list[Span] | None = None
    sounds: list[Span] | None = None
    unavailable: list[str] | None = None


class _MalformedContext(Exception):
    """A known field is missing, incorrectly typed or outside the v2 contract."""


def _value(value, kind):
    if value is None or value.WhichOneof("kind") != kind:
        raise _MalformedContext
    return getattr(value, kind)


def context_of(msg) -> SpeechContext | None:
    """Return v2 speech context or None for absent, unsupported or malformed data."""
    if not msg.HasField("speech_context"):
        return None
    fields = msg.speech_context.fields
    try:
        if _value(fields.get("schema_version"), "number_value") != 2:
            return None
        status = _value(fields.get("status"), "string_value")
        unavailable = None
        if "unavailable" in fields:
            entries = _value(fields.get("unavailable"), "list_value").values
            unavailable = [_value(item, "string_value") for item in entries]
        if not _valid_shape(fields, status, unavailable):
            return None
        return SpeechContext(
            2,
            status,
            _track(fields, "emotions"),
            _track(fields, "vocal"),
            _track(fields, "sounds"),
            unavailable,
        )
    except _MalformedContext:
        return None


def _valid_shape(data, status, missing):
    speaker = "emotions" in data and "vocal" in data
    no_speaker = "emotions" not in data and "vocal" not in data
    sounds = "sounds" in data
    match status:
        case "complete":
            return speaker and sounds and "unavailable" not in data
        case "partial":
            if missing == ["speaker"]:
                return no_speaker and sounds
            return missing == ["sounds"] and speaker and not sounds
        case "failed":
            return (
                no_speaker
                and not sounds
                and missing
                in (
                    ["speaker", "sounds"],
                    ["sounds", "speaker"],
                )
            )
    return False


def _track(data, key):
    if key not in data:
        return None
    entries = _value(data.get(key), "list_value").values
    return [_span(_value(item, "struct_value").fields, key) for item in entries]


def _span(fields, key):
    label = _value(fields.get("label"), "string_value")
    start = _value(fields.get("start_ms"), "number_value")
    end = _value(fields.get("end_ms"), "number_value")
    if not label or not _timestamp(start) or not _timestamp(end) or start >= end:
        raise _MalformedContext
    score = None
    if key == "sounds":
        score = _value(fields.get("score"), "number_value")
        if not 0 <= score <= 1:
            raise _MalformedContext
    return Span(label, int(start), int(end), score)


_MAX_SAFE_TIMESTAMP = 2**53 - 1


def _timestamp(value: float) -> bool:
    return 0 <= value <= _MAX_SAFE_TIMESTAMP and value.is_integer()
