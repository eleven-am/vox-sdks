package vox

import (
	"context"
	"errors"
	"io"
	"testing"
)

func TestReceiveCompletion(t *testing.T) {
	c := fixture(t)
	ctx := t.Context()
	t.Run("synthesis", func(t *testing.T) {
		a, err := c.Synthesize(ctx, "speech", SpeechOptions{})
		must(t, err)
		_, err = a.Recv()
		must(t, err)
		checkCompletion(t, a.Recv)
	})
	t.Run("transcription", func(t *testing.T) {
		in, out, err := c.StreamTranscription(ctx, StreamOptions{})
		must(t, err)
		must(t, in.Finish())
		_, err = out.Recv()
		must(t, err)
		checkCompletion(t, out.Recv)
	})
}
func checkCompletion[T any](t *testing.T, recv func() (T, error)) {
	t.Helper()
	if _, err := recv(); err != io.EOF {
		t.Fatalf("first read after final: got %v want io.EOF", err)
	}
	_, err := recv()
	wantKind(t, "read after completion", err, Closed)
}
func TestInterruptedRead(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	a, err := fixture(t).Synthesize(ctx, "speech", SpeechOptions{})
	must(t, err)
	cancel()
	_, err = a.Recv()
	wantKind(t, "read after cancellation", err, Closed)
	if errors.Is(rpcError(io.EOF), io.EOF) {
		t.Fatal("write after end: got EOF want Closed without EOF")
	}
}
