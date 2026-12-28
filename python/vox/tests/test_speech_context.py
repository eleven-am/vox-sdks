import json
from pathlib import Path

import pytest
from google.protobuf.struct_pb2 import Struct

from eleven_vox import vox_pb2 as p
from eleven_vox.transcription import Final, _event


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
