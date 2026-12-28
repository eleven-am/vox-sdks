package vox

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

func wantKind(t *testing.T, input string, err error, want Kind) {
	t.Helper()
	var got *Error
	if !errors.As(err, &got) || got.Kind != want {
		t.Fatalf("%s: got %v want %v", input, err, want)
	}
}

func TestClientCloseEndsWaiters(t *testing.T) {
	seen := make(chan any, 2)
	client := scenario{record: seen, onStart: func(string) *pb.ConverseServerMessage { return nil }}.client(t)
	call, err := client.Converse(t.Context(), SessionConfig{})
	must(t, err)
	result := make(chan error, 1)
	go func() { _, e := call.StartResponseAndWait(ResponseStart{}, time.Second); result <- e }()
	<-seen
	<-seen
	must(t, client.Close())
	for range call.Events() {
	}
	wantKind(t, "client close terminal", call.Err(), Closed)
	wantKind(t, "client close response waiter", <-result, Closed)
}

func TestMalformedContextKeepsFinalAndBothHalves(t *testing.T) {
	c := scenario{transcribe: func(s grpc.ServerStream) error {
		if err := s.RecvMsg(new(pb.StreamInput)); err != nil {
			return err
		}
		if err := s.SendMsg(&pb.StreamOutput{Msg: &pb.StreamOutput_Ready{Ready: new(pb.StreamReady)}}); err != nil {
			return err
		}
		for _, sc := range []*structpb.Struct{{}, nil} {
			if err := s.SendMsg(&pb.StreamOutput{Msg: &pb.StreamOutput_Transcript{Transcript: &pb.StreamTranscriptResult{Text: "heard", SpeechContext: sc}}}); err != nil {
				return err
			}
		}
		<-s.Context().Done()
		return nil
	}}.client(t)
	in, out, err := c.StreamTranscription(t.Context(), StreamOptions{})
	must(t, err)
	for _, input := range []string{"missing schema", "next final"} {
		event, err := out.Recv()
		final, ok := event.(Final)
		if err != nil || !ok || final.Text != "heard" || final.SpeechContext != nil {
			t.Fatalf("%s: got %#v, %v, want final heard without context", input, event, err)
		}
	}
	must(t, in.SendPCM([]byte{0, 0}, 16000))
	must(t, in.Finish())
}

func TestRemoteCancellationStaysRPC(t *testing.T) {
	c := scenario{transcribe: func(grpc.ServerStream) error { return status.Error(codes.Canceled, "remote cancellation") }}.client(t)
	_, _, err := c.StreamTranscription(t.Context(), StreamOptions{})
	wantKind(t, "server CANCELLED", err, RPC)
}

type stubbornStream struct{ configStream }

func (*stubbornStream) CloseSend() error { return nil }

func TestCloseForcesPendingWaiter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		call := newReceiver(&sender{stream: new(stubbornStream), cancel: cancel}, conversationCommands{}, func() (ConversationEvent, error) {
			<-ctx.Done()
			return nil, failure(Closed, "cancelled")
		})
		go call.pump()
		wait := make(chan error, 1)
		go func() { _, err := call.StartResponseAndWait(ResponseStart{}, time.Minute); wait <- err }()
		synctest.Wait()
		start := time.Now()
		must(t, call.closeCall(nil))
		if elapsed := time.Since(start); elapsed != 5*time.Second {
			t.Fatalf("unresponsive peer: got %v want 5s", elapsed)
		}
		wantKind(t, "forced close", <-wait, Closed)
	})
}

func TestUnknownOpeningDoesNotUseBacklog(t *testing.T) {
	call, err := scenario{unknownBefore: eventLimit + 1}.client(t).Converse(t.Context(), SessionConfig{})
	must(t, err)
	must(t, call.Close())
	if got := len(call.Events()); got != 1 {
		t.Fatalf("unknown opening variants: got %d events want 1", got)
	}
}
