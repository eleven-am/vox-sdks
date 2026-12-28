package vox

import (
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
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

// StartResult is either an Accepted or a Rejected value.
type StartResult interface{ startResult() }

func (Accepted) startResult() {}

func (Rejected) startResult() {}

// Error reports the rejection code without disclosing the server payload.
func (r Rejected) Error() string { return "Vox rejected command: " + string(r.Code) }

type commands interface {
	update(*pb.ConversationSessionUpdate) proto.Message
	start(*pb.ConversationResponseStart) proto.Message
	delta(*pb.ConversationResponseDelta) proto.Message
	commit(*pb.ConversationResponseCommit) proto.Message
	cancelResponse(*pb.ConversationResponseCancel) proto.Message
}

// Call shares generation-aware commands across PCM and RTC.
type Call struct {
	*sender
	recognition atomic.Uint32
	commands    commands
	terminal    error
	done        chan struct{}
	closeOnce   sync.Once
	closeDone   chan struct{}
	closeErr    error
	pendingMu   sync.Mutex
	pending     map[string]chan StartResult
}

const eventLimit = 4096

type receiver[T Event] struct {
	*Call
	events chan T
	read   func() (T, error)
}

func newReceiver[T Event](s *sender, commands commands, read func() (T, error)) *receiver[T] {
	a := &Call{sender: s, commands: commands, done: make(chan struct{}), closeDone: make(chan struct{}), pending: make(map[string]chan StartResult)}
	return &receiver[T]{Call: a, events: make(chan T, eventLimit), read: read}
}

func (a *receiver[T]) next() (T, error) {
	for {
		e, err := a.read()
		if err != nil || Event(e) != nil {
			return e, err
		}
	}
}

func (a *receiver[T]) begin(first proto.Message, limit time.Duration, valid func(T) bool) error {
	err := a.handshake(first, limit, func() error {
		e, err := a.next()
		if err != nil {
			return rpcError(err)
		}
		if !valid(e) {
			return openingError(e)
		}
		a.events <- e
		return nil
	})
	if err == nil {
		go a.pump()
	}
	return err
}

func openingError(e Event) error {
	switch v := e.(type) {
	case *invalidEvent:
		return v.err
	case *ConversationError:
		return Rejected(*v)
	case *SignalingError:
		return Rejected{Code: ErrorCode(v.Code), Message: v.Message, Recoverable: v.Recoverable, GenerationID: v.GenerationId}
	}
	return failure(Protocol, "unexpected opening event")
}

func (a *receiver[T]) pump() {
	defer close(a.events)
	defer close(a.done)
	defer a.cancel()
	for {
		e, err := a.next()
		if err == io.EOF {
			return
		}
		if err != nil {
			a.terminal = rpcError(err)
			return
		}
		if invalid, ok := Event(e).(*invalidEvent); ok {
			a.terminal = invalid.err
			return
		}
		select {
		case a.events <- e:
			a.resolve(e)
		default:
			a.terminal = failure(Closed, "event consumer stalled")
			return
		}
		if _, ok := Event(e).(*RTCClosed); ok {
			return
		}
	}
}

// Events returns the single ordered stream. After 4096 undelivered events Err reports Closed.
func (a *receiver[T]) Events() <-chan T { return a.events }

// Err returns the terminal error after Events closes, or nil while active.
func (a *Call) Err() error {
	select {
	case <-a.done:
		return a.terminal
	default:
		return nil
	}
}

func (a *Call) resolve(e Event) {
	var key string
	var result StartResult
	switch v := e.(type) {
	case *ResponseCreated:
		key = v.GenerationId
		result = Accepted{key, v.ResponseId, v.Output}
	case *ConversationError:
		key = v.GenerationID
		result = Rejected(*v)
	default:
		return
	}
	a.pendingMu.Lock()
	defer a.pendingMu.Unlock()
	select {
	case a.pending[key] <- result:
	default:
	}
}

const (
	timestampsOption = 1 << iota
	contextOption
)

// Configure initializes RTC. Vox rejects repeat updates on PCM calls.
func (a *Call) Configure(o SessionConfig) error {
	if err := validateRate(o.SampleRate); err != nil {
		return err
	}
	var flags uint32
	if o.IncludeWordTimestamps {
		flags |= timestampsOption
	}
	if o.SpeechContext {
		flags |= contextOption
	}
	a.sendMu.Lock()
	defer a.sendMu.Unlock()
	if err := a.sendLocked(a.commands.update(o.message())); err != nil {
		return err
	}
	a.recognition.Store(flags)
	return nil
}

// StartResponse requests a new generation without waiting.
func (a *Call) StartResponse(o ResponseStart) error {
	return a.send(a.commands.start(startMessage(o)))
}

func startMessage(o ResponseStart) *pb.ConversationResponseStart {
	return &pb.ConversationResponseStart{GenerationId: o.GenerationID, SupersedesGenerationId: o.SupersedesGenerationID, AllowInterruptions: o.AllowInterruptions, Output: o.Output}
}

// AppendText submits one delta.
func (a *Call) AppendText(text, generation string) error {
	return a.send(a.commands.delta(&pb.ConversationResponseDelta{Delta: text, GenerationId: generation}))
}

// Commit finishes text input.
func (a *Call) Commit(generation string) error {
	return a.send(a.commands.commit(&pb.ConversationResponseCommit{GenerationId: generation}))
}

// Cancel stops an active generation.
func (a *Call) Cancel(generation string) error {
	return a.send(a.commands.cancelResponse(&pb.ConversationResponseCancel{GenerationId: generation}))
}

// StartResponseAndWait preserves matching acknowledgements on Events.
func (a *Call) StartResponseAndWait(o ResponseStart, timeout time.Duration) (StartResult, error) {
	if o.GenerationID == "" {
		o.GenerationID = uuid.NewString()
	}
	ack := make(chan StartResult, 1)
	a.pendingMu.Lock()
	if _, loaded := a.pending[o.GenerationID]; loaded {
		a.pendingMu.Unlock()
		return nil, errors.New("duplicate pending generation")
	}
	a.pending[o.GenerationID] = ack
	a.pendingMu.Unlock()
	defer func() { a.pendingMu.Lock(); delete(a.pending, o.GenerationID); a.pendingMu.Unlock() }()
	expired := &Error{Kind: Timeout, Message: "response start", GenerationID: o.GenerationID}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	sent := make(chan error, 1)
	expires := time.Now().Add(timeout)
	request := proto.Clone(a.commands.start(startMessage(o)))
	go func() {
		a.sendMu.Lock()
		defer a.sendMu.Unlock()
		if !time.Now().Before(expires) {
			sent <- expired
			return
		}
		sent <- a.sendLocked(request)
	}()
	select {
	case err := <-sent:
		if err != nil {
			return nil, err
		}
	case <-timer.C:
		return nil, expired
	}
	select {
	case got := <-ack:
		return got, nil
	case <-a.done:
		select {
		case got := <-ack:
			return got, nil
		default:
			if a.terminal != nil {
				return nil, a.terminal
			}
			return nil, failure(Closed, "response start")
		}
	case <-timer.C:
		return nil, expired
	}
}

// SupersedeResponseAndWait requests replacement of the named generation.
func (a *Call) SupersedeResponseAndWait(old string, o ResponseStart, timeout time.Duration) (StartResult, error) {
	o.SupersedesGenerationID = old
	return a.StartResponseAndWait(o, timeout)
}

// SpeakText returns the start outcome and sends a delta and commit only on acceptance.
func (a *Call) SpeakText(text string, o ResponseStart) (StartResult, error) {
	result, err := a.StartResponseAndWait(o, speakStartTimeout)
	accepted, ok := result.(Accepted)
	if !ok {
		return result, err
	}
	if err = a.AppendText(text, accepted.GenerationID); err != nil {
		return result, err
	}
	return result, a.Commit(accepted.GenerationID)
}

func (a *Call) closeCall(last proto.Message) error {
	a.closeOnce.Do(func() { go func() { a.closeErr = a.drain(last); close(a.closeDone) }() })
	<-a.closeDone
	return a.closeErr
}
func (a *Call) drain(last proto.Message) error {
	result := make(chan error, 1)
	go func() {
		err := a.sender.finish(last)
		if err != nil {
			a.cancel()
		}
		<-a.done
		if e, ok := err.(*Error); ok && e.Kind != Closed {
			result <- err
			return
		}
		result <- a.terminal
	}()
	select {
	case err := <-result:
		var terminal *Error
		if errors.As(err, &terminal) && terminal.Kind == Closed {
			return nil
		}
		return err
	case <-time.After(closeTimeout):
		a.cancel()
		return nil
	}
}
