"""Parse browser commands and project typed conversation events onto the RTC wire."""

from dataclasses import dataclass, asdict
import json
from google.protobuf.json_format import MessageToDict
from . import vox_pb2 as p
from .events import Error, StateChanged, TranscriptDone

_MAX_GENERATION = (1 << 53) - 1


class InvalidCommand(ValueError):
    """Reject malformed input while preserving a valid request ID."""

    def __init__(self, identity=None):
        self.identity = identity
        super().__init__("invalid RTC command")


@dataclass(frozen=True)
class Offer:
    """A validated offer and its browser correlation fields."""

    identity: str | None
    sdp: str
    restart: bool
    generation: int | None


@dataclass(frozen=True)
class Close:
    """A browser request to end the session."""

    reason: str


def _parse_command(msg, identity):
    data = msg["data"]
    if not isinstance(data, dict):
        raise InvalidCommand(identity)
    if msg["type"] == "rtc.close":
        reason = data.get("reason", "client_closed")
        if not isinstance(reason, str):
            raise InvalidCommand(identity)
        return Close(reason)
    generation = data.get("generation")
    if generation is not None and (
        type(generation) is not int or not 0 < generation <= _MAX_GENERATION
    ):
        raise InvalidCommand(identity)
    if msg["type"] == "rtc.offer":
        offer = data["offer"]
        restart = data.get("restart", False)
        if (
            offer["type"] != "offer"
            or not isinstance(offer["sdp"], str)
            or not offer["sdp"].strip()
            or not isinstance(restart, bool)
        ):
            raise InvalidCommand(identity)
        return Offer(identity, offer["sdp"], restart, generation)
    if msg["type"] != "rtc.ice_candidate":
        raise InvalidCommand(identity)
    c = data["candidate"]
    if c is None:
        return p.RtcIceCandidatesComplete(generation=generation)
    if not isinstance(c["candidate"], str):
        raise InvalidCommand(identity)
    return p.RtcIceCandidate(
        candidate=c["candidate"],
        sdp_mid=c.get("sdpMid"),
        sdp_m_line_index=c.get("sdpMLineIndex"),
        username_fragment=c.get("usernameFragment"),
        generation=generation,
    )


def parse_command(frame, generated, pending):
    """Validate a browser frame and its generation before dispatching any sends."""
    identity = None
    try:
        msg = json.loads(frame["text"])
        if msg.get("id") is not None and not isinstance(msg["id"], str):
            raise InvalidCommand()
        identity = msg.get("id")
        command = _parse_command(msg, identity)
    except (TypeError, KeyError, AttributeError, ValueError, OverflowError) as exc:
        raise InvalidCommand(identity) from exc
    if isinstance(command, Close):
        return command
    if isinstance(command, Offer):
        if command.generation in pending or (generated and command.generation is None):
            raise InvalidCommand(identity)
    elif generated and not command.HasField("generation"):
        raise InvalidCommand(identity)
    return command


_NAMES = {
    StateChanged: "turn.state_changed",
    Error: "error",
    TranscriptDone: "conversation.item.input_audio_transcription.completed",
    p.ConversationSessionCreated: "session.created",
    p.ConversationSpeechStarted: "input_audio_buffer.speech_started",
    p.ConversationSpeechStopped: "input_audio_buffer.speech_stopped",
    p.ConversationTranscriptDelta: "conversation.item.input_audio_transcription.delta",
    p.ConversationTurnPreview: "turn.preview",
    p.ConversationTurnPreviewRevoked: "turn.preview.revoked",
    p.ConversationTurnEouPredicted: "turn.eou.predicted",
    p.ConversationResponseCreated: "response.created",
    p.ConversationResponseCommitted: "response.committed",
    p.ConversationResponseDone: "response.done",
    p.ConversationResponseCancelled: "response.cancelled",
    p.ConversationResponseSpokenText: "response.spoken_text.resolved",
    p.ConversationAudioClear: "response.audio.clear",
    p.ConversationAudioSuspend: "response.audio.suspend",
    p.ConversationAudioResume: "response.audio.resume",
    p.ConversationInterruptionDetected: "interruption.detected",
    p.ConversationInterruptionFalsePositive: "interruption.false_positive",
}


def _fields(msg):
    data = MessageToDict(
        msg, preserving_proto_field_name=True, always_print_fields_with_no_presence=True
    )
    for name, value in data.items():
        field = msg.DESCRIPTOR.fields_by_name[name]
        if field.type in (field.TYPE_INT64, field.TYPE_UINT64):
            data[name] = int(value)
        if name.endswith("generation_id") and not value:
            data[name] = None
    return data


def conversation_frame(event, session_id):
    """Restore the browser protocol's dotted names and numeric timing fields."""
    if isinstance(event, (Error, StateChanged)):
        data = asdict(event)
    elif isinstance(event, TranscriptDone):
        data = asdict(event)
        data.update(
            words=[_fields(word) for word in event.words], entities=[], topics=[]
        )
    else:
        data = _fields(event)
    if isinstance(event, p.ConversationSessionCreated):
        data.update(
            turn_policy=data.pop("policy", None),
            output_sample_rate=event.sample_rate,
            output_audio_format="pcm16",
            include_word_timestamps=False,
            speech_context=False,
        )
        data = {"session": data}
    data["session_id"] = session_id
    data = {
        k: v
        for k, v in data.items()
        if v is not None and not (k in {"generation_id", "reason"} and v == "")
    }
    return {"type": _NAMES[type(event)], "data": data}
