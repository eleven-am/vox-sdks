package vox

import (
	"context"
	"encoding/json"
	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"io"
	"sync"
	"time"
)

// SessionConfig leaves unset fields at Vox defaults.
type SessionConfig struct {
	STTModel, TTSModel, Voice, Language, TurnProfile   string
	SampleRate                                         uint32
	IncludeWordTimestamps, SpeechContext, TurnPreviews bool
}

func (o SessionConfig) message() *pb.ConversationSessionUpdate {
	return &pb.ConversationSessionUpdate{SttModel: o.STTModel, TtsModel: o.TTSModel, Voice: o.Voice, Language: o.Language, TurnProfile: o.TurnProfile, SampleRate: o.SampleRate, IncludeWordTimestamps: o.IncludeWordTimestamps, SpeechContext: o.SpeechContext, TurnPreviews: o.TurnPreviews}
}

// ResponseStart selects optional generation and output overrides.
type ResponseStart struct {
	GenerationID, SupersedesGenerationID string
	AllowInterruptions                   *bool
	Output                               *pb.ConversationResponseOutput
}

// Accepted describes the effective response.
type Accepted struct {
	GenerationID, ResponseID string
	Output                   *pb.ConversationResponseOutput
}

// Rejected carries the matching generation and failure details.
type Rejected ConversationError

// StartResult has one populated alternative on success.
type StartResult struct {
	Accepted *Accepted
	Rejected *Rejected
}

// Call shares generation-aware commands across PCM and RTC.
type Call struct {
	stream   grpc.ClientStream
	cancel   context.CancelFunc
	envelope func() proto.Message
	receive  func() (Event, error)
	sendMu   sync.Mutex
	closing  bool
	events   chan Event
	inbox    chan Event
	lifetime context.Context
	terminal error
	done     chan struct{}
	pending  sync.Map
}

// Conversation ends with the stream and never reconnects. The device must cancel echoes.
// The caller plays samples and must honor AudioSuspend, AudioResume and AudioClear.
type Conversation struct{ *Call }

// RTCCall permits only the creator to attach, once. Backend control cannot reattach.
// ResponseDone means Vox sent the last packet, not that the device played it.
type RTCCall struct{ *Call }

func (c *Client) newCall(ctx context.Context, service, method string) (*Call, error) {
	lifetime := ctx
	ctx, cancel := context.WithCancel(ctx)
	stream, err := c.stream(ctx, service, method)
	if err != nil {
		cancel()
		return nil, err
	}
	return &Call{stream: stream, cancel: cancel, events: make(chan Event, 1), inbox: make(chan Event), lifetime: lifetime, done: make(chan struct{})}, nil
}

// Converse configures the session before sending any audio.
func (c *Client) Converse(ctx context.Context, o SessionConfig) (*Conversation, error) {
	call, err := c.newCall(ctx, "ConversationService", "Converse")
	if err != nil {
		return nil, err
	}
	call.envelope = func() proto.Message { return &pb.ConverseClientMessage{} }
	call.receive = func() (Event, error) {
		m := new(pb.ConverseServerMessage)
		if err := call.stream.RecvMsg(m); err != nil {
			return Event{}, err
		}
		return decodeConverseServerMessage(m), nil
	}
	if err = call.begin(o.message(), 5*time.Second, func(e Event) bool { return e.SessionCreated != nil }); err != nil {
		return nil, err
	}
	return &Conversation{call}, nil
}

// AttachRTC waits up to ten seconds for the owner attachment.
func (c *Client) AttachRTC(ctx context.Context, id string) (*RTCCall, error) {
	call, err := c.newCall(ctx, "RtcService", "Control")
	if err != nil {
		return nil, err
	}
	call.envelope = func() proto.Message { return &pb.RtcControlClientMessage{} }
	call.receive = func() (Event, error) {
		m := new(pb.RtcControlServerMessage)
		if err := call.stream.RecvMsg(m); err != nil {
			return Event{}, err
		}
		return decodeRtcControlServerMessage(m), nil
	}
	if err = call.begin(&pb.RtcControlAttach{SessionId: id}, 10*time.Second, func(e Event) bool { return e.Attached != nil && e.Attached.SessionId == id }); err != nil {
		return nil, err
	}
	return &RTCCall{call}, nil
}
func (a *Call) begin(first proto.Message, limit time.Duration, valid func(Event) bool) error {
	result := make(chan error, 1)
	go func() {
		if err := a.write(first); err != nil {
			result <- err
			return
		}
		e, err := a.receive()
		if err != nil {
			result <- rpcError(err)
			return
		}
		if !valid(e) {
			result <- a.openingError(e)
			return
		}
		a.events <- e
		result <- nil
	}()
	select {
	case err := <-result:
		if err != nil {
			a.cancel()
			return err
		}
		go a.deliver()
		go a.pump()
		return nil
	case <-time.After(limit):
		a.cancel()
		return failure(Timeout, "session handshake")
	}
}
func (a *Call) write(payload proto.Message) error {
	msg := a.envelope()
	m := msg.ProtoReflect()
	fields := m.Descriptor().Fields()
	for i := 0; i < fields.Len(); i++ {
		f := fields.Get(i)
		if f.Message() == payload.ProtoReflect().Descriptor() {
			m.Set(f, protoreflect.ValueOfMessage(payload.ProtoReflect()))
			return rpcError(a.stream.SendMsg(msg))
		}
	}
	return failure(Protocol, "unsupported command")
}
func (a *Call) send(payload proto.Message) error {
	a.sendMu.Lock()
	defer a.sendMu.Unlock()
	if a.closing || a.stream.Context().Err() != nil {
		return failure(Closed, "call ended")
	}
	return a.write(payload)
}
func (a *Call) pump() {
	defer close(a.inbox)
	defer close(a.done)
	defer a.cancel()
	for {
		e, err := a.receive()
		if err == io.EOF {
			return
		}
		if err != nil {
			e.Err = rpcError(err)
		}
		a.terminal = e.Err
		a.resolve(e)
		select {
		case a.inbox <- e:
		case <-a.lifetime.Done():
			return
		}
		if e.Closed != nil || e.Err != nil {
			return
		}
	}
}
func (a *Call) resolve(e Event) {
	var key string
	var result StartResult
	switch {
	case e.ResponseCreated != nil:
		r := e.ResponseCreated
		key = r.GenerationId
		result.Accepted = &Accepted{key, r.ResponseId, r.Output}
	case e.Error != nil:
		key = e.Error.GenerationID
		v := Rejected(*e.Error)
		result.Rejected = &v
	default:
		return
	}
	if ch, ok := a.pending.Load(key); ok {
		select {
		case ch.(chan StartResult) <- result:
		default:
		}
	}
}

// Events returns the single ordered stream. Consume it throughout the call.
func (a *Call) Events() <-chan Event { return a.events }

// Configure applies updated settings.
func (a *Call) Configure(o SessionConfig) error { return a.send(o.message()) }

// StartResponse requests a new generation without waiting.
func (a *Call) StartResponse(o ResponseStart) error {
	return a.send(&pb.ConversationResponseStart{GenerationId: o.GenerationID, SupersedesGenerationId: o.SupersedesGenerationID, AllowInterruptions: o.AllowInterruptions, Output: o.Output})
}

// AppendText submits one delta.
func (a *Call) AppendText(text, generation string) error {
	return a.send(&pb.ConversationResponseDelta{Delta: text, GenerationId: generation})
}

// Commit finishes text input.
func (a *Call) Commit(generation string) error {
	return a.send(&pb.ConversationResponseCommit{GenerationId: generation})
}

// Cancel stops an active generation.
func (a *Call) Cancel(generation string) error {
	return a.send(&pb.ConversationResponseCancel{GenerationId: generation})
}

// StartResponseAndWait preserves matching acknowledgements on Events.
func (a *Call) StartResponseAndWait(o ResponseStart, timeout time.Duration) (StartResult, error) {
	if o.GenerationID == "" {
		o.GenerationID = uuid.NewString()
	}
	ack := make(chan StartResult, 1)
	if _, loaded := a.pending.LoadOrStore(o.GenerationID, ack); loaded {
		return StartResult{}, failure(Protocol, "duplicate pending generation")
	}
	defer a.pending.Delete(o.GenerationID)
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	sent := make(chan error, 1)
	go func() { sent <- a.StartResponse(o) }()
	select {
	case err := <-sent:
		if err != nil {
			return StartResult{}, err
		}
	case <-timer.C:
		a.cancel()
		return StartResult{}, failure(Timeout, "response start")
	}
	select {
	case got := <-ack:
		return got, nil
	case <-a.done:
		select {
		case got := <-ack:
			return got, nil
		default:
			return StartResult{}, failure(Closed, "response start")
		}
	case <-timer.C:
		return StartResult{}, failure(Timeout, "response start")
	}
}

// SupersedeResponseAndWait requests replacement of the named generation.
func (a *Call) SupersedeResponseAndWait(old string, o ResponseStart, timeout time.Duration) (StartResult, error) {
	o.SupersedesGenerationID = old
	return a.StartResponseAndWait(o, timeout)
}

// SpeakText sends one delta and commit if accepted. Rejections appear on Events.
func (a *Call) SpeakText(text string, o ResponseStart) (string, error) {
	r, err := a.StartResponseAndWait(o, 10*time.Second)
	if err != nil {
		return "", err
	}
	if r.Rejected != nil {
		return r.Rejected.GenerationID, nil
	}
	id := r.Accepted.GenerationID
	if err = a.AppendText(text, id); err != nil {
		return id, err
	}
	return id, a.Commit(id)
}

// SendAudio appends a PCM16 frame using zero for the configured sample rate.
func (a *Conversation) SendAudio(data []byte, rate uint32) error {
	return a.send(&pb.ConversationAudioAppend{Pcm16: data, SampleRate: rate})
}

// SendOffer relays SDP with an optional ICE restart generation.
func (a *RTCCall) SendOffer(sdp string, restart bool, generation *uint64) error {
	return a.send(&pb.RtcControlOffer{Offer: &pb.RtcSessionDescription{Type: "offer", Sdp: sdp}, Restart: restart, Generation: generation})
}

// SendCandidate relays trickled ICE.
func (a *RTCCall) SendCandidate(candidate *pb.RtcIceCandidate) error { return a.send(candidate) }

// SendCandidatesComplete marks the end of ICE candidates.
func (a *RTCCall) SendCandidatesComplete(generation *uint64) error {
	return a.send(&pb.RtcIceCandidatesComplete{Generation: generation})
}

// SendClientEvent sends a JSON application payload to the browser.
func (a *RTCCall) SendClientEvent(name string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return failure(Protocol, "invalid JSON")
	}
	return a.send(&pb.RtcClientEvent{Event: name, PayloadJson: string(data)})
}
func (a *Call) finish(last proto.Message) error {
	a.sendMu.Lock()
	if a.closing || a.stream.Context().Err() != nil {
		a.sendMu.Unlock()
		<-a.done
		return a.terminal
	}
	a.closing = true
	var err error
	if last != nil {
		err = a.write(last)
	}
	if err == nil {
		err = rpcError(a.stream.CloseSend())
	}
	a.sendMu.Unlock()
	if err != nil {
		a.cancel()
		return err
	}
	<-a.done
	return a.terminal
}

// Close half-closes input and waits for remaining events.
func (a *Conversation) Close() error { return a.finish(nil) }

// Close terminates the owned session with a reason.
func (a *RTCCall) Close(reason string) error { return a.finish(&pb.RtcControlClose{Reason: reason}) }

func (a *Call) openingError(e Event) error {
	if e.Err != nil {
		return e.Err
	}
	if e.Error != nil {
		return failure(Protocol, redact(a.stream.Context(), e.Error.Message))
	}
	if e.SignalingError != nil {
		return failure(Protocol, redact(a.stream.Context(), e.SignalingError.Message))
	}
	return failure(Protocol, "unexpected opening event")
}

// deliver separates user backpressure from the gRPC reader and acknowledgement routing.
func (a *Call) deliver() {
	defer close(a.events)
	input := a.inbox
	var queue []Event
	for input != nil || len(queue) > 0 {
		var output chan Event
		var next Event
		if len(queue) > 0 {
			output = a.events
			next = queue[0]
		}
		select {
		case <-a.lifetime.Done():
			return
		case output <- next:
			queue[0] = Event{}
			queue = queue[1:]
		case e, ok := <-input:
			if !ok {
				input = nil
				continue
			}
			queue = append(queue, e)
		}
	}
}
