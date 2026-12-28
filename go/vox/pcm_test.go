package vox

import (
	"errors"
	"testing"
)

func TestSessionAudioLimits(t *testing.T) {
	call, err := fixture(t).Converse(t.Context(), SessionConfig{SampleRate: 16000})
	must(t, err)
	defer call.Close()
	for _, tc := range []struct {
		size int
		rate uint32
	}{{0, 0}, {1, 0}, {6402, 0}, {2, 8000}} {
		err := call.SendAudio(make([]byte, tc.size), tc.rate)
		var sdk *Error
		if err == nil || errors.As(err, &sdk) {
			t.Errorf("input %d bytes at %d Hz: got %v want local argument error", tc.size, tc.rate, err)
		}
	}
	must(t, call.SendAudio(make([]byte, 6400), 0))
	must(t, call.SendAudio(make([]byte, 2), 16000))
}

func TestOpeningRequiresNegotiatedRate(t *testing.T) {
	_, err := scenario{zeroRate: true}.client(t).Converse(t.Context(), SessionConfig{})
	wantKind(t, "zero sample rate in SessionCreated", err, Protocol)
}
