package vox

import (
	"context"
	"errors"
	"io"
	"reflect"
	"testing"
)

func TestInvalidTokens(t *testing.T) {
	for _, token := range []string{"", "a b", "a\n", "é"} {
		c, err := NewClient("http://127.0.0.1:1", func(context.Context) (string, error) { return token, nil })
		if err != nil {
			t.Fatal(err)
		}
		_, err = c.Health(t.Context())
		var got *Error
		if !errors.As(err, &got) || got.Kind != InvalidToken {
			t.Errorf("%q: got %v want InvalidToken", token, err)
		}
		c.Close()
	}
}

func TestSamples(t *testing.T) {
	got, err := pcm16([]byte{0, 0, 0, 191, 0, 0, 0, 63, 0, 0, 0, 64})
	if err != nil || !reflect.DeepEqual(got, []byte{0, 192, 0, 64, 255, 127}) {
		t.Errorf("[-.5,.5,2]: got %v %v want [-16384,16384,32767]", got, err)
	}
	if _, err = pcm16([]byte{1}); err == nil {
		t.Fatal("one byte: got success want Protocol")
	}
}

func TestProviderError(t *testing.T) {
	cause := errors.New("private")
	c, err := NewClient("http://127.0.0.1:1", func(context.Context) (string, error) { return "", cause })
	must(t, err)
	defer c.Close()
	_, err = c.Health(t.Context())
	var got *Error
	if !errors.As(err, &got) || got.Kind != TokenUnavailable || !errors.Is(err, cause) {
		t.Fatalf("provider failure: got %v want TokenUnavailable with cause", err)
	}
}

func TestSendEOFMeansClosed(t *testing.T) {
	var got *Error
	err := rpcError(io.EOF)
	if !errors.As(err, &got) || got.Kind != Closed {
		t.Fatalf("send after EOF: got %v want Closed", err)
	}
}

func TestSpeakRefusal(t *testing.T) {
	a, err := scenario{onStart: rejectStart}.client(t).Converse(t.Context(), SessionConfig{})
	must(t, err)
	defer a.Close()
	result, err := a.SpeakText("x", ResponseStart{GenerationID: "reject"})
	if id, ok := result.(Rejected); err != nil || !ok || id.GenerationID != "reject" {
		t.Fatalf("refusal: got %v %v want rejection with no error", result, err)
	}
}
