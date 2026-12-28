package vox

import (
	"context"
	"errors"
	"fmt"
	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/gorilla/websocket"
	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
	"io"
	"net"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func fixture(t *testing.T) *Client {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var requests, tokens atomic.Int32
	server := grpc.NewServer(grpc.UnknownServiceHandler(func(_ any, s grpc.ServerStream) error {
		method, _ := grpc.MethodFromServerStream(s)
		want := fmt.Sprintf("Bearer token%d", requests.Add(1))
		got := metadata.ValueFromIncomingContext(s.Context(), "authorization")
		if len(got) != 1 || got[0] != want {
			t.Errorf("%s got %v want %v", method, got, want)
		}
		switch method {
		case "/vox.StreamingService/StreamTranscribe":
			return fakeTranscribe(s)
		case "/vox.ConversationService/Converse":
			return fakeCall(s)
		case "/vox.RtcService/Control":
			return fakeControl(s)
		default:
			return fakeRequest(method, s)
		}
	}))
	go server.Serve(l)
	t.Cleanup(server.Stop)
	c, err := NewClient("http://"+l.Addr().String(), func(context.Context) (string, error) { return fmt.Sprintf("token%d", tokens.Add(1)), nil })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}
func exchange(s grpc.ServerStream, req any, result func() any) error {
	if err := s.RecvMsg(req); err != nil {
		return err
	}
	return s.SendMsg(result())
}
func fakeRequest(method string, s grpc.ServerStream) error {
	switch method {
	case "/vox.HealthService/Health":
		return exchange(s, &pb.HealthRequest{}, func() any { return &pb.HealthResponse{Status: "ok"} })
	case "/vox.ModelService/List":
		return exchange(s, &pb.ListModelsRequest{}, func() any { return &pb.ListModelsResponse{Models: []*pb.ModelInfo{{Name: "list"}}} })
	case "/vox.ModelService/Show":
		r := new(pb.ShowRequest)
		return exchange(s, r, func() any { return &pb.ShowResponse{Name: r.Name} })
	case "/vox.SynthesisService/ListVoices":
		r := new(pb.ListVoicesRequest)
		return exchange(s, r, func() any { return &pb.ListVoicesResponse{Voices: []*pb.VoiceInfo{{Model: r.Model}}} })
	case "/vox.SynthesisService/CreateVoice":
		r := new(pb.CreateVoiceRequest)
		return exchange(s, r, func() any { return &pb.CreateVoiceResponse{Voice: &pb.VoiceInfo{Name: r.Name, Language: r.Language}} })
	case "/vox.SynthesisService/DeleteVoice":
		r := new(pb.DeleteVoiceRequest)
		return exchange(s, r, func() any { return &pb.DeleteVoiceResponse{Id: r.Id, Deleted: true} })
	case "/vox.SynthesisService/Synthesize":
		r := new(pb.SynthesizeRequest)
		return exchange(s, r, func() any { return &pb.AudioChunk{Audio: []byte{0, 0, 0, 63}, SampleRate: 24000, IsFinal: true} })
	case "/vox.TranscriptionService/Transcribe":
		r := new(pb.TranscribeRequest)
		return exchange(s, r, func() any { return &pb.TranscribeResponse{Text: string(r.Audio), Language: r.Language} })
	case "/vox.RtcService/CreateSession":
		return exchange(s, &pb.RtcCreateSessionRequest{}, func() any { return &pb.RtcSessionBootstrap{SessionId: "owner"} })
	}
	return fmt.Errorf("unexpected %s", method)
}
func fakeTranscribe(s grpc.ServerStream) error {
	var text string
	for {
		r := new(pb.StreamInput)
		if err := s.RecvMsg(r); err != nil {
			return err
		}
		switch {
		case r.GetConfig() != nil:
			if err := s.SendMsg(&pb.StreamOutput{Msg: &pb.StreamOutput_Ready{Ready: &pb.StreamReady{}}}); err != nil {
				return err
			}
		case r.GetEndOfStream() != nil:
			return s.SendMsg(&pb.StreamOutput{Msg: &pb.StreamOutput_Transcript{Transcript: &pb.StreamTranscriptResult{Text: text}}})
		default:
			text += string(r.GetAudio().GetPcm16()) + string(r.GetOpusFrame().GetData()) + string(r.GetEncodedAudio().GetData())
		}
	}
}
func fakeCall(s grpc.ServerStream) error {
	for {
		r := new(pb.ConverseClientMessage)
		err := s.RecvMsg(r)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		out := new(pb.ConverseServerMessage)
		switch {
		case r.GetSessionUpdate() != nil:
			voice := r.GetSessionUpdate().Voice
			if err := sendOpening(s, voice); err != nil || voice == "end" {
				return err
			}
			continue
		case r.GetResponseStart() != nil:
			id := r.GetResponseStart().GenerationId
			if id == "timeout" {
				continue
			}
			if id == "reject" {
				out.Msg = &pb.ConverseServerMessage_Error{Error: &pb.ConversationError{GenerationId: id, Code: "response_failed"}}
			} else {
				out.Msg = &pb.ConverseServerMessage_ResponseCreated{ResponseCreated: &pb.ConversationResponseCreated{GenerationId: id, ResponseId: "accepted"}}
			}
		default:
			continue
		}
		if err = s.SendMsg(out); err != nil {
			return err
		}
	}
}
func fakeControl(s grpc.ServerStream) error {
	for {
		r := new(pb.RtcControlClientMessage)
		if err := s.RecvMsg(r); err != nil {
			return err
		}
		out := new(pb.RtcControlServerMessage)
		switch {
		case r.GetAttach() != nil:
			out.Msg = &pb.RtcControlServerMessage_Attached{Attached: &pb.RtcSessionAttached{SessionId: r.GetAttach().SessionId}}
		case r.GetOffer() != nil:
			out.Msg = &pb.RtcControlServerMessage_Answer{Answer: &pb.RtcControlAnswer{Generation: r.GetOffer().Generation, Answer: &pb.RtcSessionDescription{Type: "answer", Sdp: r.GetOffer().Offer.Sdp}}}
		case r.GetCandidatesComplete() != nil:
			out.Msg = &pb.RtcControlServerMessage_CandidatesComplete{CandidatesComplete: r.GetCandidatesComplete()}
		case r.GetClose() != nil:
			return s.SendMsg(&pb.RtcControlServerMessage{Msg: &pb.RtcControlServerMessage_Closed{Closed: &pb.RtcControlClosed{Reason: r.GetClose().Reason}}})
		default:
			continue
		}
		if err := s.SendMsg(out); err != nil {
			return err
		}
	}
}
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("got %v want success", err)
	}
}
func TestSpeech(t *testing.T) {
	c := fixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	h, err := c.Health(ctx)
	must(t, err)
	if h.Status != "ok" {
		t.Fatalf("health got %v want ok", h)
	}
	models, err := c.ListModels(ctx)
	must(t, err)
	if models.Models[0].Name != "list" {
		t.Fatalf("list got %v want list", models)
	}
	m, err := c.ShowModel(ctx, "test")
	must(t, err)
	if m.Name != "test" {
		t.Fatalf("show got %v want test", m)
	}
	v, err := c.ListVoices(ctx, "model")
	must(t, err)
	if v.Voices[0].Model != "model" {
		t.Fatalf("voice filter got %v want model", v)
	}
	ref, err := c.CreateVoice(ctx, "name", []byte{1}, VoiceOptions{Language: "es"})
	must(t, err)
	if ref.Voice.Language != "es" {
		t.Fatalf("create got %v want es", ref)
	}
	d, err := c.DeleteVoice(ctx, "v")
	must(t, err)
	if d.Id != "v" {
		t.Fatalf("delete got %v want v", d)
	}
	result, err := c.Transcribe(ctx, []byte("hello"), TranscribeOptions{Language: "en"})
	must(t, err)
	if result.Text != "hello" || result.Language != "en" {
		t.Fatalf("transcribe got %v want hello en", result)
	}
	data, rate, err := c.SynthesizeAll(ctx, "a", SpeechOptions{})
	must(t, err)
	if string(data) != "\x00\x40" || rate != 24000 {
		t.Fatalf("synth got %v %d want [0 64] 24000", data, rate)
	}
	i, e, err := c.StreamTranscription(ctx, nil)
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
}
func TestCall(t *testing.T) {
	c := fixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	a, err := c.Converse(ctx, SessionConfig{})
	must(t, err)
	ack, err := a.StartResponseAndWait(ResponseStart{}, time.Second)
	must(t, err)
	if ack.Accepted == nil || ack.Accepted.GenerationID == "" {
		t.Fatalf("start got %v want accepted with generation", ack)
	}
	r, err := a.SupersedeResponseAndWait(ack.Accepted.GenerationID, ResponseStart{GenerationID: "reject"}, time.Second)
	must(t, err)
	if r.Rejected == nil || r.Rejected.GenerationID != "reject" {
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
	must(t, conn.WriteMessage(1, []byte(`{"id":"q","type":"rtc.offer","data":{"offer":{"type":"offer","sdp":"abc"},"generation":2}}`)))
	must(t, conn.ReadJSON(&answer))
	if answer.ID != "q" || answer.Type != "rtc.answer" {
		t.Fatalf("offer got %v want q rtc.answer", answer)
	}
	must(t, conn.WriteMessage(1, []byte(`{"type":"rtc.ice_candidate","data":{"generation":2,"candidate":null}}`)))
	must(t, conn.ReadJSON(&ice))
	if ice.Type != "rtc.ice_candidate" {
		t.Fatalf("end got %v want ice candidate", ice)
	}
	must(t, conn.WriteMessage(1, []byte(`{"type":"rtc.close","data":{}}`)))
}

func TestPeerEnd(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	a, err := fixture(t).Converse(ctx, SessionConfig{Voice: "end"})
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
	a, err := fixture(t).Converse(ctx, SessionConfig{Voice: "backlog"})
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

func sendOpening(s grpc.ServerStream, voice string) error {
	count := 1
	if voice == "backlog" {
		count = 201
	}
	if voice == "overflow" {
		count = eventLimit + 1
	}
	for range count {
		err := s.SendMsg(&pb.ConverseServerMessage{Msg: &pb.ConverseServerMessage_SessionCreated{SessionCreated: &pb.ConversationSessionCreated{}}})
		if err != nil {
			return err
		}
	}
	return nil
}
func TestBoundedBacklog(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	a, err := fixture(t).Converse(ctx, SessionConfig{Voice: "overflow"})
	must(t, err)
	<-a.done
	if err = a.Close(); err == nil {
		t.Fatal("overflow: got success want terminal failure")
	}
}
