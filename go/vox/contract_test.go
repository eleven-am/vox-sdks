package vox

import (
	"context"
	"errors"

	"net/http/httptest"
	"strings"

	"testing"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/gorilla/websocket"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("got %v want success", err)
	}
}

func TestUnaryMapping(t *testing.T) {
	c := fixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	t.Run("Health", func(t *testing.T) {
		h, err := c.Health(ctx)
		must(t, err)
		if h.Status != "ok" {
			t.Fatalf("health got %v want ok", h)
		}
	})
	t.Run("ListModels", func(t *testing.T) {
		models, err := c.ListModels(ctx)
		must(t, err)
		if models.Models[0].Name != "list" {
			t.Fatalf("list got %v want list", models)
		}
	})
	t.Run("ShowModel", func(t *testing.T) {
		m, err := c.ShowModel(ctx, "test")
		must(t, err)
		if m.Name != "test" {
			t.Fatalf("show got %v want test", m)
		}
	})
	t.Run("ListVoices", func(t *testing.T) {
		v, err := c.ListVoices(ctx, "model")
		must(t, err)
		if v.Voices[0].Model != "model" {
			t.Fatalf("voice filter got %v want model", v)
		}
	})
	t.Run("CreateVoice", func(t *testing.T) {
		ref, err := c.CreateVoice(ctx, "name", []byte{1}, VoiceOptions{Language: "es"})
		must(t, err)
		if ref.Voice.Language != "es" {
			t.Fatalf("create got %v want es", ref)
		}
	})
	t.Run("DeleteVoice", func(t *testing.T) {
		d, err := c.DeleteVoice(ctx, "v")
		must(t, err)
		if d.Id != "v" {
			t.Fatalf("delete got %v want v", d)
		}
	})
}

func TestAudioMapping(t *testing.T) {
	c := fixture(t)
	ctx := t.Context()
	t.Run("Transcribe", func(t *testing.T) {
		result, err := c.Transcribe(ctx, []byte("hello"), TranscribeOptions{Language: "en"})
		must(t, err)
		if result.Text != "hello" || result.Language != "en" {
			t.Fatalf("transcribe got %v want hello en", result)
		}
	})
	t.Run("SynthesizeAll", func(t *testing.T) {
		audio, err := c.SynthesizeAll(ctx, "a", SpeechOptions{})
		must(t, err)
		data, rate := audio.PCM16, audio.SampleRate
		if string(data) != "\x00\x40" || rate != 24000 {
			t.Fatalf("synth got %v %d want [0 64] 24000", data, rate)
		}
	})
	t.Run("StreamTranscription", func(t *testing.T) {
		i, e, err := c.StreamTranscription(ctx, StreamOptions{})
		must(t, err)
		must(t, i.SendPCM([]byte("1"), 16000))
		must(t, i.SendOpus([]byte("2"), 48000, 1))
		must(t, i.SendEncoded([]byte("3"), "wav"))
		must(t, i.Finish())
		event, err := e.Recv()
		must(t, err)
		if event.(Final).Text != "123" {
			t.Fatalf("stream got %v want 123", event)
		}
	})
}

func TestCall(t *testing.T) {
	nstart := 0
	c := scenario{onStart: func(id string) *pb.ConverseServerMessage {
		nstart++
		switch nstart {
		case 1:
			return acceptStart(id)
		case 2:
			return rejectStart(id)
		default:
			return nil
		}
	}}.client(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	a, err := c.Converse(ctx, SessionConfig{})
	must(t, err)
	ack, err := a.StartResponseAndWait(ResponseStart{}, time.Second)
	must(t, err)
	accepted, ok := ack.(Accepted)
	if !ok || accepted.GenerationID == "" {
		t.Fatalf("start got %v want accepted with generation", ack)
	}
	r, err := a.SupersedeResponseAndWait(accepted.GenerationID, ResponseStart{GenerationID: "reject"}, time.Second)
	must(t, err)
	refused, ok := r.(Rejected)
	if !ok || refused.GenerationID != "reject" || refused.Code != ResponseFailed {
		t.Fatalf("supersede got %v want rejection", r)
	}
	_, err = a.StartResponseAndWait(ResponseStart{GenerationID: "timeout"}, time.Millisecond*50)
	var failure *Error
	if !errors.As(err, &failure) || failure.Kind != Timeout {
		t.Fatalf("no ack got %v want timeout", err)
	}
	must(t, a.Close())
	n := 0
	for range a.Events() {
		n++
	}
	if n != 3 {
		t.Fatalf("events got %d want 3", n)
	}
	if err = a.Commit(""); !errors.As(err, &failure) || failure.Kind != Closed {
		t.Fatalf("after close got %v want closed", err)
	}
}

func TestRelay(t *testing.T) {
	srv := httptest.NewServer(Gateway{Client: fixture(t)})
	defer srv.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	must(t, err)
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(4 * time.Second))
	var ready, answer, ice envelope
	must(t, conn.ReadJSON(&ready))
	if ready.Type != "gateway.ready" {
		t.Fatalf("open got %v want gateway.ready", ready)
	}
	must(t, conn.WriteMessage(websocket.TextMessage, []byte(`{"id":"q","type":"rtc.offer","data":{"offer":{"type":"offer","sdp":"abc"},"generation":2}}`)))
	var created envelope
	must(t, conn.ReadJSON(&created))
	if created.Type != "session.created" {
		t.Fatalf("default configuration: got %v want session.created", created)
	}
	must(t, conn.ReadJSON(&answer))
	if answer.ID != "q" || answer.Type != "rtc.answer" || answer.Data.(map[string]any)["generation"] != float64(2) || answer.Data.(map[string]any)["answer"].(map[string]any)["sdp"] != "abc" {
		t.Fatalf("offer got %v want q rtc.answer", answer)
	}
	must(t, conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"rtc.ice_candidate","data":{"generation":2,"candidate":null}}`)))
	must(t, conn.ReadJSON(&ice))
	if ice.Type != "rtc.ice_candidate" {
		t.Fatalf("end got %v want ice candidate", ice)
	}
	must(t, conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"rtc.close","data":{"reason":"user"}}`)))
	var terminal envelope
	must(t, conn.ReadJSON(&terminal))
	if terminal.Type != "rtc.session.closed" || terminal.Data.(map[string]any)["reason"] != "user" {
		t.Fatalf("close: got %v want user reason", terminal)
	}
	_, _, err = conn.ReadMessage()
	var closeFrame *websocket.CloseError
	if !errors.As(err, &closeFrame) || closeFrame.Text != "user" {
		t.Fatalf("close frame after user hangup: got %v want user", err)
	}
}

func TestPeerEnd(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	a, err := scenario{endAfterOpening: true}.client(t).Converse(ctx, SessionConfig{})
	must(t, err)
	for range a.Events() {
	}
	var got *Error
	if err = a.Cancel(""); !errors.As(err, &got) || got.Kind != Closed {
		t.Fatalf("peer end: got %v want Closed", err)
	}
}

func TestBacklog(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	a, err := scenario{openingCount: 201}.client(t).Converse(ctx, SessionConfig{})
	must(t, err)
	_, err = a.StartResponseAndWait(ResponseStart{}, time.Second)
	must(t, err)
	must(t, a.Close())
	n := 0
	for range a.Events() {
		n++
	}
	if n != 202 {
		t.Fatalf("backlog: got %d events want 202", n)
	}
}

func TestStartTimeoutBehindSender(t *testing.T) {
	c := fixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	a, err := c.Converse(ctx, SessionConfig{})
	must(t, err)
	a.sendMu.Lock()
	_, err = a.StartResponseAndWait(ResponseStart{}, 10*time.Millisecond)
	a.sendMu.Unlock()
	var got *Error
	if !errors.As(err, &got) || got.Kind != Timeout {
		t.Fatalf("locked send: got %v want timeout", err)
	}
	_, err = a.StartResponseAndWait(ResponseStart{}, time.Second)
	must(t, err)
	must(t, a.Close())
}

func TestBoundedBacklog(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	a, err := scenario{openingCount: eventLimit + 1}.client(t).Converse(ctx, SessionConfig{})
	must(t, err)
	<-a.done
	must(t, a.Close())
	var got *Error
	if !errors.As(a.Err(), &got) || got.Kind != Closed {
		t.Fatalf("overflow: got %v want Closed", a.Err())
	}
}
