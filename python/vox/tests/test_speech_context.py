import json
from pathlib import Path

import pytest
from google.protobuf.struct_pb2 import Struct

from eleven_vox import vox_pb2 as p
from eleven_vox.events import decode
from eleven_vox.transcription import Final, _event, transcript


def final_with(data):
    context = Struct()
    context.update(data)
    msg = p.StreamTranscriptResult(text="heard", speech_context=context)
    event = _event(p.StreamOutput(transcript=msg))
    assert isinstance(event, Final) and event.text == "heard", (data, event)
    return event


def test_speech_context_shared_fixture():
    path = Path(__file__).resolve().parents[3] / "fixtures/speech-context-v2.json"
    context = final_with(json.loads(path.read_text())).speech_context
    assert context.status == "complete"
    assert context.sounds[0].score == 0.42
    assert context.sounds[1].label == "inside, small room"


@pytest.mark.parametrize(
    "data",
    [
        {},
        dict(
            schema_version=2,
            status="partial",
            unavailable=["speaker"],
            emotions=None,
            sounds=[],
        ),
        dict(
            schema_version=2,
            status="partial",
            unavailable=["speaker"],
            sounds=[dict(label="x", start_ms=0, end_ms=2**53, score=0.42)],
        ),
        dict(schema_version=1, status="complete", vocal=[], emotions=[], sounds=[]),
        dict(schema_version=2, status="complete"),
        dict(schema_version=2, status="failed", unavailable=["sounds", "sounds"]),
        dict(
            schema_version=2,
            status="partial",
            unavailable=["speaker"],
            sounds=[dict(label="x", start_ms=0, end_ms=8, score=2)],
        ),
    ],
)
def test_bad_speech_context_is_omitted(data):
    assert final_with(data).speech_context is None


@pytest.mark.parametrize("number", [float("nan"), float("inf"), float("-inf")])
@pytest.mark.parametrize("field", ["root", "span", "emotions", "vocal"])
def test_unknown_numbers_are_ignored(field, number):
    data = dict(schema_version=2, status="complete", emotions=[], vocal=[], sounds=[])
    span = dict(label="laugh", start_ms=0, end_ms=7)
    if field == "root":
        data["future"] = number
    elif field == "span":
        data["sounds"] = [dict(span, score=0.4, future=number)]
    else:
        data[field] = [dict(span, score=number)]
    context = final_with(data).speech_context
    assert context is not None and context.status == "complete", (data, context)


def test_nan_in_sound_score_invalidates_only_enrichment():
    sound = dict(label="rain", start_ms=0, end_ms=7, score=float("nan"))
    data = dict(
        schema_version=2, status="complete", emotions=[], vocal=[], sounds=[sound]
    )
    assert final_with(data).speech_context is None


@pytest.mark.parametrize("score", [0, 1])
def test_sound_scores_at_zero_and_one_are_kept(score):
    sound = dict(label="rain", start_ms=0, end_ms=7, score=score)
    data = dict(
        schema_version=2, status="complete", emotions=[], vocal=[], sounds=[sound]
    )
    assert final_with(data).speech_context.sounds[0].score == score


@pytest.mark.parametrize("invalid", [dict(end_ms=0), dict(label="")])
def test_invalid_span_drops_only_context(invalid):
    sound = dict(label="rain", start_ms=0, end_ms=7, score=1)
    data = dict(
        schema_version=2,
        status="complete",
        emotions=[],
        vocal=[],
        sounds=[sound | invalid],
    )
    assert final_with(data).speech_context is None


def test_unset_known_field_keeps_all_transcripts():
    context = Struct()
    context.update(
        dict(schema_version=2, status="complete", emotions=[], vocal=[], sounds=[])
    )
    context.fields["status"].Clear()
    unary = transcript(p.TranscribeResponse(text="heard", speech_context=context))
    assert (unary.text, unary.speech_context) == ("heard", None)
    done = decode(
        p.ConverseServerMessage(
            transcript_done=dict(transcript="heard", speech_context=context)
        )
    )
    assert (done.transcript, done.speech_context) == ("heard", None)
    final = _event(
        p.StreamOutput(transcript=dict(text="heard", speech_context=context))
    )
    assert (final.text, final.speech_context) == ("heard", None)
