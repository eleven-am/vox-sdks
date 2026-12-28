package vox

import (
	"context"
	"errors"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/protobuf/proto"
)

type conversationCommands struct{}

func (conversationCommands) update(v *pb.ConversationSessionUpdate) proto.Message {
	return &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_SessionUpdate{SessionUpdate: v}}
}

func (conversationCommands) start(v *pb.ConversationResponseStart) proto.Message {
	return &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_ResponseStart{ResponseStart: v}}
}

func (conversationCommands) delta(v *pb.ConversationResponseDelta) proto.Message {
	return &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_ResponseDelta{ResponseDelta: v}}
}

func (conversationCommands) commit(v *pb.ConversationResponseCommit) proto.Message {
	return &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_ResponseCommit{ResponseCommit: v}}
}

func (conversationCommands) cancelResponse(v *pb.ConversationResponseCancel) proto.Message {
	return &pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_ResponseCancel{ResponseCancel: v}}
}

// Conversation ends with the stream and never reconnects. The device must cancel echoes.
// The caller plays samples and must honor AudioSuspend, AudioResume and AudioClear.
type Conversation struct {
	*receiver[ConversationEvent]
}

// Converse waits up to five seconds for SessionCreated or returns Timeout.
func (c *Client) Converse(ctx context.Context, o SessionConfig) (*Conversation, error) {
	return c.ConverseWithTimeout(ctx, o, sessionCreatedTimeout)
}

// ConverseWithTimeout applies limit to the initial configuration handshake.
func (c *Client) ConverseWithTimeout(ctx context.Context, o SessionConfig, limit time.Duration) (*Conversation, error) {
	if err := validateRate(o.SampleRate); err != nil {
		return nil, err
	}
	s, err := c.open(ctx, rpcConversationServiceConverse)
	if err != nil {
		return nil, err
	}
	a := newReceiver(s, conversationCommands{}, func() (ConversationEvent, error) {
		m := new(pb.ConverseServerMessage)
		if err := s.stream.RecvMsg(m); err != nil {
			return nil, err
		}
		return decodeConverseServerMessage(m), nil
	})
	a.applied = recognitionFrom(o)
	err = a.begin(a.commands.update(o.message()), limit, func(e ConversationEvent) bool {
		created, ok := e.(*SessionCreated)
		if ok && created.SampleRate != 0 && validateRate(created.SampleRate) == nil {
			created.recognition = a.applied
			a.sampleRate.Store(created.SampleRate)
		}
		return a.sampleRate.Load() != 0
	})
	if err != nil {
		return nil, err
	}
	return &Conversation{a}, nil
}

// SendAudio appends up to 200 ms of complete mono PCM16 samples. A zero rate uses the configured rate.
func (a *Conversation) SendAudio(data []byte, rate uint32) error {
	sessionRate := a.sampleRate.Load()
	if rate != 0 && rate != sessionRate {
		return errors.New("PCM rate must match the session")
	}
	if len(data) == 0 || len(data)%2 != 0 || len(data) > int(sessionRate)*2/5 {
		return errors.New("expected a complete PCM16 packet of at most 200 ms")
	}
	v := &pb.ConversationAudioAppend{Pcm16: data, SampleRate: rate}
	return a.send(&pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_AudioAppend{AudioAppend: v}})
}

// Close half-closes input and drains events for up to five seconds.
func (a *Conversation) Close() error { return a.closeCall(nil) }
