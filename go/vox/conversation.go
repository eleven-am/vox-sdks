package vox

import (
	"context"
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
type Conversation struct{ *receiver[ConversationEvent] }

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
		event := decodeConverseServerMessage(m)
		if created, ok := event.(*SessionCreated); ok {
			created.recognition = recognitionFrom(o)
		}
		return event, nil
	})
	err = a.begin(a.commands.update(o.message()), limit, func(e ConversationEvent) bool { _, ok := e.(*SessionCreated); return ok })
	if err != nil {
		return nil, err
	}
	return &Conversation{a}, nil
}

// SendAudio appends PCM16 samples. A zero rate uses the configured rate.
func (a *Conversation) SendAudio(data []byte, rate uint32) error {
	if err := validateRate(rate); err != nil {
		return err
	}
	v := &pb.ConversationAudioAppend{Pcm16: data, SampleRate: rate}
	return a.send(&pb.ConverseClientMessage{Msg: &pb.ConverseClientMessage_AudioAppend{AudioAppend: v}})
}

// Close half-closes input and drains events for up to five seconds.
func (a *Conversation) Close() error { return a.closeCall(nil) }
