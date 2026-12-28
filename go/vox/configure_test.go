package vox

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"google.golang.org/grpc"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
)

func TestConfigureWaitsForRejection(t *testing.T) {
	c := scenario{onUpdate: func(*pb.ConversationSessionUpdate) *pb.ConverseServerMessage { return rejectStart("") }}.client(t)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	call, err := c.AttachRTC(ctx, "owner")
	must(t, err)
	defer call.Close("done")
	err = call.Configure(SessionConfig{Language: "unsupported"})
	var got Rejected
	if !errors.As(err, &got) || got.Code != ResponseFailed || !got.Recoverable {
		t.Fatalf("rejected update: got %v want recoverable ResponseFailed", err)
	}
}

type configStream struct {
	grpc.ClientStream
	writes int
}

func (s *configStream) Context() context.Context { return context.Background() }
func (s *configStream) SendMsg(any) error        { s.writes++; return nil }

func TestConfigureSerializesUntilAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stream := new(configStream)
		call := newReceiver[Event](&sender{stream: stream}, rtcCommands{}, nil)
		replies := make(chan error, 2)
		go func() { replies <- call.Configure(SessionConfig{SpeechContext: true}) }()
		synctest.Wait()
		go func() { replies <- call.Configure(SessionConfig{IncludeWordTimestamps: true}) }()
		synctest.Wait()
		if stream.writes != 1 || len(replies) != 0 {
			t.Fatalf("two updates before acknowledgement: got %d writes and %d replies, want 1 and 0", stream.writes, len(replies))
		}
		first := &SessionCreated{ConversationSessionCreated: new(pb.ConversationSessionCreated)}
		call.snapshotConfig(first)
		call.resolve(first)
		synctest.Wait()
		if stream.writes != 2 || len(replies) != 1 {
			t.Fatalf("first acknowledgement: got %d writes and %d replies, want 2 and 1", stream.writes, len(replies))
		}
		second := &SessionCreated{ConversationSessionCreated: new(pb.ConversationSessionCreated)}
		call.snapshotConfig(second)
		call.resolve(second)
		must(t, <-replies)
		must(t, <-replies)
		if first.recognition != (recognitionSettings{speechContext: true}) || second.recognition != (recognitionSettings{timestamps: true}) {
			t.Fatalf("context then timestamps: got %+v and %+v, want distinct applied settings", first.recognition, second.recognition)
		}
	})
}

func TestGenerationErrorLeavesConfigurationPending(t *testing.T) {
	ack := make(chan StartResult, 1)
	update := &configuration{answer: make(chan error, 1)}
	call := &Call{pending: map[string]chan StartResult{"g": ack}, update: update}
	call.resolve(&ConversationError{GenerationID: "g", Code: ResponseFailed})
	if len(ack) != 1 || len(update.answer) != 0 {
		t.Fatalf("response error for g: got %d starts and %d updates answered, want 1 and 0", len(ack), len(update.answer))
	}
	call.resolve(&ConversationError{Code: CommandInvalid})
	var got Rejected
	if !errors.As(<-update.answer, &got) || got.Code != CommandInvalid {
		t.Fatalf("unscoped error: got %v want command_invalid", got)
	}
}

func TestUnrelatedErrorsDuringConfigure(t *testing.T) {
	for _, event := range []Event{&ConversationError{GenerationID: "expired"}, &SignalingError{new(pb.RtcSignalingError)}} {
		update := &configuration{settings: recognitionSettings{speechContext: true}, answer: make(chan error, 1)}
		call := &Call{update: update}
		call.resolve(event)
		if len(update.answer) != 0 {
			t.Errorf("%T during update: got premature answer, want pending", event)
			continue
		}
		created := &SessionCreated{ConversationSessionCreated: new(pb.ConversationSessionCreated)}
		call.snapshotConfig(created)
		call.resolve(created)
		must(t, <-update.answer)
		repeated := &SessionCreated{ConversationSessionCreated: new(pb.ConversationSessionCreated)}
		call.snapshotConfig(repeated)
		if !created.recognition.speechContext || repeated.recognition != created.recognition {
			t.Errorf("%T before success: got flags %+v then %+v, want speech context both times", event, created.recognition, repeated.recognition)
		}
	}
}
