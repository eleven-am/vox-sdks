package vox

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/gorilla/websocket"
)

func TestRelayZeroValues(t *testing.T) {
	cases := []struct {
		event ConversationEvent
		keys  string
	}{
		{&SpeechStarted{new(pb.ConversationSpeechStarted)}, "timestamp_ms"},
		{&SpeechStopped{new(pb.ConversationSpeechStopped)}, "timestamp_ms"},
		{&TranscriptDelta{new(pb.ConversationTranscriptDelta)}, "delta start_ms end_ms"},
		{&TranscriptDone{}, "transcript language start_ms end_ms entities topics"},
		{&TurnPreview{new(pb.ConversationTurnPreview)}, "preview_id transcript start_ms end_ms"},
		{&TurnPreviewRevoked{new(pb.ConversationTurnPreviewRevoked)}, "preview_id"},
		{&TurnEouPredicted{new(pb.ConversationTurnEouPredicted)}, "probability threshold decision action delay_ms turn_detector start_ms end_ms"},
		{&StateChanged{}, "state previous_state"},
		{&SessionCreated{ConversationSessionCreated: new(pb.ConversationSessionCreated)}, "session"},
		{&ResponseCreated{&pb.ConversationResponseCreated{Output: new(pb.ConversationResponseOutput)}}, "response_id output"},
		{&ResponseCommitted{new(pb.ConversationResponseCommitted)}, "response_id"},
		{&ResponseDone{new(pb.ConversationResponseDone)}, "response_id"},
		{&ResponseCancelled{new(pb.ConversationResponseCancelled)}, "response_id reason"},
		{&ResponseSpokenText{new(pb.ConversationResponseSpokenText)}, "response_id spoken_text partial_status played_audio_ms"},
		{&AudioClear{new(pb.ConversationAudioClear)}, "response_id"},
		{&AudioSuspend{new(pb.ConversationAudioSuspend)}, "response_id candidate_id"},
		{&AudioResume{new(pb.ConversationAudioResume)}, "response_id candidate_id"},
		{&InterruptionDetected{new(pb.ConversationInterruptionDetected)}, "response_id vad_active_ms partial_transcript"},
		{&InterruptionFalsePositive{new(pb.ConversationInterruptionFalsePositive)}, "response_id vad_active_ms partial_transcript"},
		{&ConversationError{}, "code message recoverable"},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var up websocket.Upgrader
		s, err := up.Upgrade(w, req, nil)
		if err != nil {
			t.Errorf("upgrade: got %v want success", err)
			return
		}
		defer s.Close()
		r := relay{socket: s, sessionID: "s"}
		for _, tc := range cases {
			if err := r.conversation(tc.event); err != nil {
				t.Errorf("%T: got %v want delivery", tc.event, err)
				return
			}
		}
	}))
	defer server.Close()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	must(t, err)
	defer c.Close()
	for _, tc := range cases {
		var got envelope
		must(t, c.ReadJSON(&got))
		fields := got.Data.(map[string]any)
		want := strings.Fields(tc.keys + " session_id")
		if len(fields) != len(want) {
			t.Errorf("%T: got %v want keys %v", tc.event, fields, want)
		}
		for _, key := range want {
			if fields[key] == nil {
				t.Errorf("%T: got %v want %s", tc.event, fields, key)
				break
			}
		}
	}
}

func TestRelayHoldsOfferDuringHook(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	record := make(chan any, 8)
	server := httptest.NewServer(Gateway{Client: scenario{record: record}.client(t), OnSession: func(*http.Request, *RTCCall) error { close(entered); <-release; return nil }})
	defer server.Close()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	must(t, err)
	defer c.Close()
	<-entered
	<-record
	<-record
	err = c.WriteMessage(websocket.TextMessage, []byte(`{"id":"q","type":"rtc.offer","data":{"offer":{"type":"offer","sdp":"abc"},"generation":2}}`))
	select {
	case m := <-record:
		t.Errorf("paused hook: got %v want no offer", m)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	must(t, err)
	c.SetReadDeadline(time.Now().Add(time.Second))
	for _, want := range []string{"gateway.ready", "rtc.answer"} {
		var got envelope
		must(t, c.ReadJSON(&got))
		if got.Type != want {
			t.Fatalf("queued offer: got %v want %s", got, want)
		}
	}
}

func TestRelayDoesNotAnnounceEndedCall(t *testing.T) {
	server := httptest.NewServer(Gateway{Client: fixture(t), OnSession: func(_ *http.Request, call *RTCCall) error {
		return call.Close("expired")
	}})
	defer server.Close()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	must(t, err)
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(time.Second))
	var got envelope
	must(t, c.ReadJSON(&got))
	if got.Type != "gateway.error" {
		t.Fatalf("call ended in hook: got %s want gateway.error", got.Type)
	}
	if message := got.Data.(map[string]any)["message"]; message != "expired" {
		t.Fatalf("expired hook: got %v want expired", message)
	}
	_, _, err = c.ReadMessage()
	if closed, ok := err.(*websocket.CloseError); !ok || closed.Text != "expired" {
		t.Fatalf("expired close: got %v want expired", err)
	}
}
