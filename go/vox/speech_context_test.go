package vox

import (
	"math"
	"os"
	"reflect"
	"testing"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/structpb"
)

func decodeDone(t *testing.T, data []byte) *TranscriptDone {
	t.Helper()
	var sc structpb.Struct
	must(t, protojson.Unmarshal(data, &sc))
	msg := &pb.ConverseServerMessage_TranscriptDone{TranscriptDone: &pb.ConversationTranscriptDone{Transcript: "heard", SpeechContext: &sc}}
	event := decodeConverseServerMessage(&pb.ConverseServerMessage{Msg: msg})
	done, ok := event.(*TranscriptDone)
	if !ok || done.Transcript != "heard" {
		t.Fatalf("context %s: got %#v, want transcript heard", data, event)
	}
	return done
}

func TestSpeechContextSharedFixture(t *testing.T) {
	data, err := os.ReadFile("../../fixtures/speech-context-v2.json")
	must(t, err)
	got := decodeDone(t, data).SpeechContext
	if got == nil || got.Status != "complete" || len(got.Sounds) != 2 || got.Sounds[0].Score == nil || *got.Sounds[0].Score != 0.42 || got.Sounds[1].Label != "inside, small room" {
		t.Fatalf("v2 fixture: got %+v, want complete with two sounds and first score 0.42", got)
	}
}

func TestBadSpeechContextIsOmitted(t *testing.T) {
	for _, s := range []string{
		`{"schema_version":2,"status":"partial","unavailable":["speaker"],"sounds":[{"label":"x","start_ms":0,"end_ms":9007199254740992,"score":0.42}]}`,
		`{"schema_version":2,"status":"partial","unavailable":["speaker"],"emotions":null,"sounds":[]}`,
		`{"schema_version":1,"status":"complete","vocal":[],"emotions":[],"sounds":[]}`,
		`{"schema_version":2,"status":"complete"}`,
		`{"schema_version":2,"status":"failed","unavailable":["sounds","sounds"]}`,
		`{"schema_version":2,"status":"partial","unavailable":["speaker"],"sounds":[{"label":"x","start_ms":0,"end_ms":8,"score":2}]}`,
	} {
		if got := decodeDone(t, []byte(s)).SpeechContext; got != nil {
			t.Errorf("%s: got %+v, want nil", s, got)
		}
	}
}

func TestSpeechContextIgnoresUnknownNaN(t *testing.T) {
	data, err := os.ReadFile("../../fixtures/speech-context-v2.json")
	must(t, err)
	var context structpb.Struct
	must(t, protojson.Unmarshal(data, &context))
	want := speechContext(&context)
	span := context.Fields["sounds"].GetListValue().Values[0].GetStructValue()
	for name, object := range map[string]*structpb.Struct{"root": &context, "sound": span} {
		object.Fields["future"] = structpb.NewNumberValue(math.NaN())
		got := speechContext(&context)
		if want == nil || !reflect.DeepEqual(got, want) {
			t.Errorf("NaN in unknown %s field: got %+v, want %+v", name, got, want)
		}
		delete(object.Fields, "future")
	}
}
