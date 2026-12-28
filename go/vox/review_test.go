package vox

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/gorilla/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"
)

func TestOpeningRefusal(t *testing.T) {
	_, err := scenario{rejectConfig: true}.client(t).Converse(t.Context(), SessionConfig{})
	var got Rejected
	if !errors.As(err, &got) || got.Code != ResponseFailed || !got.Recoverable {
		t.Fatalf("invalid config: got %#v want recoverable response_failed", err)
	}
}

func TestUnknownEventKeepsCallAlive(t *testing.T) {
	call, err := scenario{invalidEvent: true}.client(t).Converse(t.Context(), SessionConfig{})
	must(t, err)
	defer call.Close()
	<-call.Events()
	_, err = call.StartResponseAndWait(ResponseStart{}, time.Second)
	must(t, err)
}

func TestTimeoutReportsCancelableID(t *testing.T) {
	script := scenario{record: make(chan any, 3), onStart: func(string) *pb.ConverseServerMessage { return nil }}
	call, err := script.client(t).Converse(t.Context(), SessionConfig{})
	must(t, err)
	defer call.Close()
	_, err = call.StartResponseAndWait(ResponseStart{}, 100*time.Millisecond)
	var got *Error
	if !errors.As(err, &got) || got.Kind != Timeout || got.GenerationID == "" {
		t.Fatalf("missing ack: got %#v want Timeout with ID", err)
	}
	<-script.record
	request := (<-script.record).(*pb.ConverseClientMessage)
	if request.GetResponseStart().GenerationId != got.GenerationID {
		t.Fatalf("timeout: got %s want %s", got.GenerationID, request.GetResponseStart().GenerationId)
	}
}

func TestRelayRefusesBeforeReady(t *testing.T) {
	srv := httptest.NewServer(Gateway{Client: fixture(t), OnSession: func(r *http.Request, c *RTCCall) error {
		if r.URL.Path != "/restricted" || c == nil {
			t.Errorf("restricted: got %s %v want request and attached call", r.URL.Path, c)
		}
		return errors.New("private reason")
	}})
	defer srv.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/restricted", nil)
	must(t, err)
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(time.Second))
	var got envelope
	must(t, conn.ReadJSON(&got))
	if got.Type != "gateway.error" {
		t.Fatalf("refused hook: got %v want gateway.error", got)
	}
	_, _, err = conn.ReadMessage()
	if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		t.Fatalf("hook failure: got %v want close frame", err)
	}
}

func TestFloatConversionEdges(t *testing.T) {
	for _, x := range []float32{-.5, .5, -2, 2} {
		b := binary.LittleEndian.AppendUint32(nil, math.Float32bits(x))
		got, err := pcm16(b)
		must(t, err)
		want := int16(math.Round(float64(min(1, max(-1, x))) * 32767))
		if actual := int16(binary.LittleEndian.Uint16(got)); actual != want {
			t.Errorf("sample %g: got %d want %d", x, actual, want)
		}
	}
	if _, err := pcm16(binary.LittleEndian.AppendUint32(nil, math.Float32bits(float32(math.NaN())))); err == nil {
		t.Fatal("NaN: got success want Protocol")
	}
}

func (f scenario) want(t *testing.T, want proto.Message) {
	t.Helper()
	select {
	case got := <-f.record:
		if !proto.Equal(got.(proto.Message), want) {
			t.Fatalf("input %T: got %v want %v", want, got, want)
		}
	case <-time.After(time.Second):
		t.Fatalf("input %T: got no message want %v", want, want)
	}
}

func TestSpeechRequestFields(t *testing.T) {
	f := scenario{record: make(chan any, 8)}
	c := f.client(t)
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	params := map[string]any{"x": 1.0}
	_, err := c.SynthesizeAll(ctx, "hi", SpeechOptions{Model: "m", Voice: "v", Language: "es", Speed: 1.2, Params: params})
	must(t, err)
	fields, _ := structpb.NewStruct(params)
	f.want(t, &pb.SynthesizeRequest{Input: "hi", Model: "m", Voice: "v", Language: "es", Speed: 1.2, Params: fields})
	_, err = c.CreateVoice(ctx, "ref", []byte("audio"), VoiceOptions{Gender: "f", ReferenceText: "hello", Language: "en"})
	must(t, err)
	f.want(t, &pb.CreateVoiceRequest{Name: "ref", Audio: []byte("audio"), Gender: "f", ReferenceText: "hello", Language: "en", FormatHint: "wav"})
	_, err = c.Transcribe(ctx, []byte("audio"), TranscribeOptions{Model: "m", FormatHint: "wav", WordTimestamps: true, SpeechContext: true})
	must(t, err)
	f.want(t, &pb.TranscribeRequest{Model: "m", FormatHint: "wav", WordTimestamps: true, SpeechContext: true, Audio: []byte("audio")})
	_, err = c.CreateRTCSession(ctx, proto.Bool(true))
	must(t, err)
	f.want(t, &pb.RtcCreateSessionRequest{BrowserEvents: proto.Bool(true)})
}

func TestAudioFrameFields(t *testing.T) {
	f := scenario{record: make(chan any, 8)}
	in, out, err := f.client(t).StreamTranscription(t.Context(), StreamOptions{SampleRate: 16000, Model: "test", Partials: true})
	must(t, err)
	must(t, in.SendPCM([]byte("a"), 16000))
	must(t, in.SendOpus([]byte("b"), 48000, 1))
	must(t, in.SendEncoded([]byte("c"), "wav"))
	must(t, in.Finish())
	_, err = out.Recv()
	must(t, err)
	f.want(t, &pb.StreamInput{Msg: &pb.StreamInput_Config{Config: &pb.StreamConfig{SampleRate: 16000, Model: "test", Partials: true}}})
	f.want(t, &pb.StreamInput{Msg: &pb.StreamInput_Audio{Audio: &pb.AudioFrame{Pcm16: []byte("a"), SampleRate: 16000}}})
	f.want(t, &pb.StreamInput{Msg: &pb.StreamInput_OpusFrame{OpusFrame: &pb.OpusFrame{Data: []byte("b"), SampleRate: 48000, Channels: 1}}})
	f.want(t, &pb.StreamInput{Msg: &pb.StreamInput_EncodedAudio{EncodedAudio: &pb.EncodedAudioFrame{Data: []byte("c"), Format: "wav"}}})
}

func TestPCMCommands(t *testing.T) {
	f := scenario{record: make(chan any, 8)}
	call, err := f.client(t).Converse(t.Context(), SessionConfig{Voice: "amy", SpeechContext: true})
	must(t, err)
	must(t, call.SendAudio([]byte("frames"), 16000))
	must(t, call.AppendText("x", "id"))
	must(t, call.Commit("id"))
	must(t, call.Cancel("id"))
	must(t, call.Close())
	f.want(t, &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_SessionUpdate{SessionUpdate: &pb.ConversationSessionUpdate{Voice: "amy", SpeechContext: true}}})
	f.want(t, &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_AudioAppend{AudioAppend: &pb.ConversationAudioAppend{Pcm16: []byte("frames"), SampleRate: 16000}}})
	f.want(t, &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_ResponseDelta{ResponseDelta: &pb.ConversationResponseDelta{Delta: "x", GenerationId: "id"}}})
	f.want(t, &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_ResponseCommit{ResponseCommit: &pb.ConversationResponseCommit{GenerationId: "id"}}})
	f.want(t, &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_ResponseCancel{ResponseCancel: &pb.ConversationResponseCancel{GenerationId: "id"}}})
}

func TestRTCCommands(t *testing.T) {
	f := scenario{record: make(chan any, 8)}
	call, err := f.client(t).AttachRTC(t.Context(), "owner")
	must(t, err)
	must(t, call.Configure(SessionConfig{Language: "it"}))
	ice := &pb.RtcIceCandidate{Candidate: "ice", SdpMid: proto.String("mid"), Generation: proto.Uint64(4)}
	must(t, call.SendCandidate(ice))
	must(t, call.SendClientEvent("menu", map[string]string{"action": "open"}))
	must(t, call.Close("done"))
	f.want(t, &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_Attach{Attach: &pb.RtcControlAttach{SessionId: "owner"}}})
	f.want(t, &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_SessionUpdate{SessionUpdate: &pb.ConversationSessionUpdate{Language: "it"}}})
	f.want(t, &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_Candidate{Candidate: ice}})
	f.want(t, &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_ClientEvent{ClientEvent: &pb.RtcClientEvent{Event: "menu", PayloadJson: `{"action":"open"}`}}})
	f.want(t, &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_Close{Close: &pb.RtcControlClose{Reason: "done"}}})
}

func TestSignalAndConversationFrames(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var upgrader websocket.Upgrader
		c, err := upgrader.Upgrade(w, req, nil)
		if err != nil {
			t.Errorf("upgrade: got %v want success", err)
			return
		}
		defer c.Close()
		r := relay{sessionID: "fixture", socket: c, pending: map[uint64]string{4: "q"}}
		frames := []Event{&Candidate{&pb.RtcIceCandidate{Candidate: "ice", SdpMid: proto.String("mid"), SdpMLineIndex: proto.Uint32(2), Generation: proto.Uint64(4)}}, &SignalingError{&pb.RtcSignalingError{Code: "bad_offer"}}, &StateChanged{Thinking, Listening}, &ConversationError{Code: CommandFailed}}
		for _, e := range frames {
			if err := r.forward(e); err != nil {
				t.Errorf("forward %T: got %v want success", e, err)
			}
		}
	}))
	defer srv.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	must(t, err)
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var ice, signal, state, failed envelope
	for _, f := range []*envelope{&ice, &signal, &state, &failed} {
		must(t, conn.ReadJSON(f))
	}
	data := ice.Data.(map[string]any)
	candidate := data["candidate"].(map[string]any)
	if candidate["sdpMid"] != "mid" || candidate["sdpMLineIndex"] != float64(2) || data["generation"] != float64(4) {
		t.Fatalf("trickle got %v want mid 2 generation 4", ice)
	}
	if signal.ID != "q" || signal.Type != "rtc.signaling_error" {
		t.Fatalf("error without generation got %v want q", signal)
	}
	if state.Data.(map[string]any)["session_id"] != "fixture" || state.Type != "turn.state_changed" || failed.Type != "error" {
		t.Fatalf("conversation got %v %v want state then error", state, failed)
	}
}

func TestOversizeIsCallerError(t *testing.T) {
	var sdk *Error
	_, err := new(Client).Transcribe(t.Context(), make([]byte, maxRecordingBytes+1), TranscribeOptions{})
	if err == nil || errors.As(err, &sdk) || !strings.Contains(err.Error(), "/v1/audio/transcriptions") {
		t.Fatalf("64 MiB + 1 byte: got %v want native argument error with HTTP route", err)
	}
}

func TestMalformedResponseOutput(t *testing.T) {
	msg := &pb.ConverseServerMessage{Msg: &pb.ConverseServerMessage_ResponseCreated{ResponseCreated: &pb.ConversationResponseCreated{GenerationId: "g"}}}
	if got := decodeConverseServerMessage(msg); !badPayload(got) {
		t.Fatalf("absent effective output: got %T, want Protocol", got)
	}
}

func TestMalformedWireJSON(t *testing.T) {
	msg := &pb.RtcControlServerMessage{Msg: &pb.RtcControlServerMessage_Event{Event: &pb.RtcWireEvent{PayloadJson: "{"}}}
	if got := decodeRtcControlServerMessage(msg); !badPayload(got) {
		t.Fatalf("malformed wire JSON: got %T, want Protocol", got)
	}
}
func badPayload(event Event) bool {
	invalid, ok := event.(*invalidEvent)
	var e *Error
	return ok && errors.As(invalid.err, &e) && e.Kind == Protocol
}
