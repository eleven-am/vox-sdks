package vox

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"sync/atomic"
	"testing"

	"github.com/eleven-am/vox-sdks/go/vox/pb"

	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/types/known/structpb"
)

type scenario struct {
	unaryContext    *structpb.Struct
	expireOnAttach  bool
	endControl      <-chan error
	transcribe      func(grpc.ServerStream) error
	unknownBefore   int
	zeroRate        bool
	openingCount    int
	endAfterOpening bool
	rejectConfig    bool
	invalidEvent    bool
	onStart         func(string) *pb.ConverseServerMessage
	record          chan any
	onUpdate        func(*pb.ConversationSessionUpdate) *pb.ConverseServerMessage
}
type recordingServer struct {
	grpc.ServerStream
	record chan any
}

func (s recordingServer) RecvMsg(msg any) error {
	err := s.ServerStream.RecvMsg(msg)
	if err == nil && s.record != nil {
		s.record <- msg
	}
	return err
}

func fixture(t *testing.T) *Client { t.Helper(); return scenario{}.client(t) }

func (script scenario) client(t *testing.T) *Client {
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
		s = recordingServer{s, script.record}
		switch method {
		case "/vox.StreamingService/StreamTranscribe":
			if script.transcribe != nil {
				return script.transcribe(s)
			}
			return fakeTranscribe(s)
		case "/vox.ConversationService/Converse":
			return script.fakeCall(s)
		case "/vox.RtcService/Control":
			return script.fakeControl(s)
		default:
			return script.fakeRequest(method, s)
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

func (script scenario) fakeRequest(method string, s grpc.ServerStream) error {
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
		return exchange(s, r, func() any {
			return &pb.TranscribeResponse{Text: string(r.Audio), Language: r.Language, SpeechContext: script.unaryContext}
		})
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
			if err := s.SendMsg(&pb.StreamOutput{}); err != nil {
				return err
			}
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

func acceptStart(id string) *pb.ConverseServerMessage {
	return &pb.ConverseServerMessage{Msg: &pb.ConverseServerMessage_ResponseCreated{ResponseCreated: &pb.ConversationResponseCreated{GenerationId: id, ResponseId: "accepted", Output: &pb.ConversationResponseOutput{}}}}
}

func rejectStart(id string) *pb.ConverseServerMessage {
	return &pb.ConverseServerMessage{Msg: &pb.ConverseServerMessage_Error{Error: &pb.ConversationError{GenerationId: id, Code: "response_failed", Recoverable: true}}}
}

func (f scenario) fakeCall(s grpc.ServerStream) error {
	first := new(pb.ConverseClientMessage)
	if err := s.RecvMsg(first); err != nil {
		return err
	}
	if first.GetSessionUpdate() == nil {
		return errors.New("first command must configure")
	}
	for range f.unknownBefore {
		if err := s.SendMsg(new(pb.ConverseServerMessage)); err != nil {
			return err
		}
	}
	if f.zeroRate {
		return s.SendMsg(&pb.ConverseServerMessage{Msg: &pb.ConverseServerMessage_SessionCreated{SessionCreated: new(pb.ConversationSessionCreated)}})
	}
	if f.rejectConfig {
		return s.SendMsg(rejectStart(""))
	}
	if err := sendOpening(s, max(1, f.openingCount), first.GetSessionUpdate().SampleRate); err != nil || f.endAfterOpening {
		return err
	}
	if f.invalidEvent {
		if err := s.SendMsg(&pb.ConverseServerMessage{}); err != nil {
			return err
		}
	}
	return f.respond(s)
}

func (f scenario) respond(s grpc.ServerStream) error {
	if f.onStart == nil {
		f.onStart = acceptStart
	}
	for {
		r := new(pb.ConverseClientMessage)
		err := s.RecvMsg(r)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if r.GetResponseStart() == nil {
			continue
		}
		reply := f.onStart(r.GetResponseStart().GenerationId)
		if reply != nil {
			if err = s.SendMsg(reply); err != nil {
				return err
			}
		}
	}
}

func (f scenario) fakeControl(s grpc.ServerStream) error {
	for {
		r := new(pb.RtcControlClientMessage)
		if err := s.RecvMsg(r); err != nil {
			return err
		}
		out := new(pb.RtcControlServerMessage)
		switch {
		case r.GetAttach() != nil:
			out.Msg = &pb.RtcControlServerMessage_Attached{Attached: &pb.RtcSessionAttached{SessionId: r.GetAttach().SessionId}}
		case r.GetSessionUpdate() != nil:
			reply := &pb.ConverseServerMessage{Msg: &pb.ConverseServerMessage_SessionCreated{SessionCreated: &pb.ConversationSessionCreated{Language: r.GetSessionUpdate().Language}}}
			if f.onUpdate != nil {
				reply = f.onUpdate(r.GetSessionUpdate())
			}
			out.Msg = &pb.RtcControlServerMessage_Conversation{Conversation: reply}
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
		if f.expireOnAttach {
			return s.SendMsg(&pb.RtcControlServerMessage{Msg: &pb.RtcControlServerMessage_Closed{Closed: &pb.RtcControlClosed{Reason: "expired"}}})
		}
		if f.endControl != nil {
			return f.waitControl(s)
		}
	}
}

func sendOpening(s grpc.ServerStream, count int, rate uint32) error {
	if rate == 0 {
		rate = 16000
	}
	for range count {
		err := s.SendMsg(&pb.ConverseServerMessage{Msg: &pb.ConverseServerMessage_SessionCreated{SessionCreated: &pb.ConversationSessionCreated{SampleRate: rate}}})
		if err != nil {
			return err
		}
	}
	return nil
}

func (f scenario) waitControl(s grpc.ServerStream) error {
	select {
	case end := <-f.endControl:
		return end
	case <-s.Context().Done():
		return s.Context().Err()
	}
}
