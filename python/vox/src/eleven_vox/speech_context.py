"""Versioned speech-context decoding."""

from dataclasses import dataclass
from google.protobuf.json_format import Error, MessageToDict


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


def context_of(msg) -> SpeechContext | None:
    """Keep the transcript when optional enrichment is missing or invalid."""
    if not msg.HasField("speech_context"):
        return None
    try:
        data = MessageToDict(msg.speech_context)
        if data.get("schema_version") != 2 or not _valid_shape(data):
            return None
        return SpeechContext(
            2,
            data["status"],
            _track(data, "emotions"),
            _track(data, "vocal"),
            _track(data, "sounds"),
            data.get("unavailable"),
        )
    except (Error, KeyError, ValueError, TypeError, OverflowError, RecursionError):
        return None


def _valid_shape(data):
    speaker = "emotions" in data and "vocal" in data
    no_speaker = "emotions" not in data and "vocal" not in data
    sounds = "sounds" in data
    missing = data.get("unavailable")
    match data.get("status"):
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
    values = data[key]
    if not isinstance(values, list):
        raise ValueError
    return [_span(value, key) for value in values]


def _span(value, key):
    label = value["label"]
    start, end = value["start_ms"], value["end_ms"]
    if not isinstance(label, str) or not label:
        raise ValueError
    if not _timestamp(start) or not _timestamp(end) or start >= end:
        raise ValueError
    score = None
    if key == "sounds":
        score = value["score"]
        if type(score) not in (int, float) or not 0 <= score <= 1:
            raise ValueError
    return Span(label, int(start), int(end), score)


_MAX_SAFE_TIMESTAMP = 2**53 - 1


def _timestamp(value):
    return (
        type(value) in (int, float)
        and 0 <= value <= _MAX_SAFE_TIMESTAMP
        and int(value) == value
    )
