package vox

import (
	"encoding/json"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
)

// State retains unknown server states unchanged.
type State string

const (
	// Idle indicates no active input.
	Idle State = "idle"
	// Listening indicates an active input turn.
	Listening State = "listening"
	// Thinking indicates pending output.
	Thinking State = "thinking"
	// Speaking indicates active output.
	Speaking State = "speaking"
	// Paused indicates temporarily suspended audio.
	Paused State = "paused"
	// Interrupted indicates an interrupted response.
	Interrupted State = "interrupted"
)

// ErrorCode preserves unknown server error codes.
type ErrorCode string

const (
	// RejectedTurnState indicates a conflicting turn.
	RejectedTurnState ErrorCode = "response_rejected_turn_state"
	// RejectedUserSpeech indicates concurrent speech.
	RejectedUserSpeech ErrorCode = "response_rejected_user_speech"
	// StaleGeneration identifies a superseded generation.
	StaleGeneration ErrorCode = "response_stale_generation"
	// AlreadyActive indicates an active response.
	AlreadyActive ErrorCode = "response_already_active"
	// ResponseFailed indicates synthesis failure.
	ResponseFailed ErrorCode = "response_failed"
	// CommandInvalid indicates a bad command.
	CommandInvalid ErrorCode = "command_invalid"
	// CommandFailed indicates a failed control command.
	CommandFailed ErrorCode = "command_failed"
	// SessionFailed indicates an unrecoverable session.
	SessionFailed ErrorCode = "session_failed"
)

// StateChanged represents a turn transition.
type StateChanged struct{ State, PreviousState State }

// ConversationError is an event rather than a stream failure.
type ConversationError struct {
	Code         ErrorCode
	Message      string
	Recoverable  bool
	GenerationID string
}

// TranscriptDone commits the final transcript for a user turn.
// SpeechContext is nil for absent, malformed or unsupported enrichment.
type TranscriptDone struct {
	Transcript, Language string
	StartMS, EndMS       uint32
	EOUProbability       *float32
	Words                []*pb.WordTimestamp
	SpeechContext        *SpeechContext
	PreviewID            *uint64
}

// BrowserEvent carries a decoded application message.
type BrowserEvent struct {
	Name string
	JSON json.RawMessage
}

// Event is one typed conversation or signaling event on an RTC call.
type Event interface{ event() }

// ConversationEvent is the subset shared with PCM calls.
type ConversationEvent interface {
	Event
	conversationEvent()
}

// invalidEvent reports malformed known payloads to the reader.
type invalidEvent struct{ err error }

func (*invalidEvent) event() {}

func (*invalidEvent) conversationEvent() {}

// SessionCreated exposes the ConversationSessionCreated payload.
type SessionCreated struct {
	*pb.ConversationSessionCreated
	recognition recognitionSettings
}

func (*SessionCreated) event() {}

func (*SessionCreated) conversationEvent() {}

// SpeechStarted exposes the ConversationSpeechStarted payload.
type SpeechStarted struct{ *pb.ConversationSpeechStarted }

func (*SpeechStarted) event() {}

func (*SpeechStarted) conversationEvent() {}

// SpeechStopped exposes the ConversationSpeechStopped payload.
type SpeechStopped struct{ *pb.ConversationSpeechStopped }

func (*SpeechStopped) event() {}

func (*SpeechStopped) conversationEvent() {}

func (*TranscriptDone) event() {}

func (*TranscriptDone) conversationEvent() {}

// ResponseCreated exposes the ConversationResponseCreated payload.
type ResponseCreated struct {
	*pb.ConversationResponseCreated
}

func (*ResponseCreated) event() {}

func (*ResponseCreated) conversationEvent() {}

// AudioDelta exposes the ConversationAudioDelta payload.
type AudioDelta struct{ *pb.ConversationAudioDelta }

func (*AudioDelta) event() {}

func (*AudioDelta) conversationEvent() {}

// ResponseDone exposes the ConversationResponseDone payload.
type ResponseDone struct{ *pb.ConversationResponseDone }

func (*ResponseDone) event() {}

func (*ResponseDone) conversationEvent() {}

// ResponseCancelled exposes the ConversationResponseCancelled payload.
type ResponseCancelled struct {
	*pb.ConversationResponseCancelled
}

func (*ResponseCancelled) event() {}

func (*ResponseCancelled) conversationEvent() {}

func (*StateChanged) event() {}

func (*StateChanged) conversationEvent() {}

func (*ConversationError) event() {}

func (*ConversationError) conversationEvent() {}

// ResponseCommitted exposes the ConversationResponseCommitted payload.
type ResponseCommitted struct {
	*pb.ConversationResponseCommitted
}

func (*ResponseCommitted) event() {}

func (*ResponseCommitted) conversationEvent() {}

// AudioClear exposes the ConversationAudioClear payload.
type AudioClear struct{ *pb.ConversationAudioClear }

func (*AudioClear) event() {}

func (*AudioClear) conversationEvent() {}

// InterruptionDetected exposes the ConversationInterruptionDetected payload.
type InterruptionDetected struct {
	*pb.ConversationInterruptionDetected
}

func (*InterruptionDetected) event() {}

func (*InterruptionDetected) conversationEvent() {}

// InterruptionFalsePositive exposes the ConversationInterruptionFalsePositive payload.
type InterruptionFalsePositive struct {
	*pb.ConversationInterruptionFalsePositive
}

func (*InterruptionFalsePositive) event() {}

func (*InterruptionFalsePositive) conversationEvent() {}

// TurnEouPredicted exposes the ConversationTurnEouPredicted payload.
type TurnEouPredicted struct {
	*pb.ConversationTurnEouPredicted
}

func (*TurnEouPredicted) event() {}

func (*TurnEouPredicted) conversationEvent() {}

// TranscriptDelta exposes the ConversationTranscriptDelta payload.
type TranscriptDelta struct {
	*pb.ConversationTranscriptDelta
}

func (*TranscriptDelta) event() {}

func (*TranscriptDelta) conversationEvent() {}

// AudioSuspend exposes the ConversationAudioSuspend payload.
type AudioSuspend struct{ *pb.ConversationAudioSuspend }

func (*AudioSuspend) event() {}

func (*AudioSuspend) conversationEvent() {}

// AudioResume exposes the ConversationAudioResume payload.
type AudioResume struct{ *pb.ConversationAudioResume }

func (*AudioResume) event() {}

func (*AudioResume) conversationEvent() {}

// ResponseSpokenText exposes the ConversationResponseSpokenText payload.
type ResponseSpokenText struct {
	*pb.ConversationResponseSpokenText
}

func (*ResponseSpokenText) event() {}

func (*ResponseSpokenText) conversationEvent() {}

// TurnPreview exposes the ConversationTurnPreview payload.
type TurnPreview struct{ *pb.ConversationTurnPreview }

func (*TurnPreview) event() {}

func (*TurnPreview) conversationEvent() {}

// TurnPreviewRevoked exposes the ConversationTurnPreviewRevoked payload.
type TurnPreviewRevoked struct {
	*pb.ConversationTurnPreviewRevoked
}

func (*TurnPreviewRevoked) event() {}

func (*TurnPreviewRevoked) conversationEvent() {}

// Attached exposes the RtcSessionAttached payload.
type Attached struct{ *pb.RtcSessionAttached }

func (*Attached) event() {}

// Answer exposes the RtcControlAnswer payload.
type Answer struct{ *pb.RtcControlAnswer }

func (*Answer) event() {}

// Candidate exposes the RtcIceCandidate payload.
type Candidate struct{ *pb.RtcIceCandidate }

func (*Candidate) event() {}

// CandidatesComplete exposes the RtcIceCandidatesComplete payload.
type CandidatesComplete struct{ *pb.RtcIceCandidatesComplete }

func (*CandidatesComplete) event() {}

// SignalingError exposes the RtcSignalingError payload.
type SignalingError struct{ *pb.RtcSignalingError }

func (*SignalingError) event() {}

// RTCClosed exposes the RtcControlClosed payload.
type RTCClosed struct{ *pb.RtcControlClosed }

func (*RTCClosed) event() {}

func (*BrowserEvent) event() {}

// WireEvent exposes the RtcWireEvent payload.
type WireEvent struct{ *pb.RtcWireEvent }

func (*WireEvent) event() {}

func decodeConverseServerMessage(msg *pb.ConverseServerMessage) ConversationEvent {
	switch x := msg.Msg.(type) {
	case *pb.ConverseServerMessage_SessionCreated:
		return &SessionCreated{ConversationSessionCreated: x.SessionCreated}
	case *pb.ConverseServerMessage_SpeechStarted:
		return &SpeechStarted{x.SpeechStarted}
	case *pb.ConverseServerMessage_SpeechStopped:
		return &SpeechStopped{x.SpeechStopped}
	case *pb.ConverseServerMessage_TranscriptDone:
		t := x.TranscriptDone
		sc := speechContext(t.SpeechContext)
		return &TranscriptDone{t.Transcript, t.Language, t.StartMs, t.EndMs, t.EouProbability, t.Words, sc, t.PreviewId}
	case *pb.ConverseServerMessage_ResponseCreated:
		if x.ResponseCreated.GetOutput() == nil {
			return &invalidEvent{failure(Protocol, "missing effective response output")}
		}
		return &ResponseCreated{x.ResponseCreated}
	case *pb.ConverseServerMessage_AudioDelta:
		return &AudioDelta{x.AudioDelta}
	case *pb.ConverseServerMessage_ResponseDone:
		return &ResponseDone{x.ResponseDone}
	case *pb.ConverseServerMessage_ResponseCancelled:
		return &ResponseCancelled{x.ResponseCancelled}
	case *pb.ConverseServerMessage_StateChanged:
		return &StateChanged{State(x.StateChanged.State), State(x.StateChanged.PreviousState)}
	case *pb.ConverseServerMessage_Error:
		return &ConversationError{ErrorCode(x.Error.Code), x.Error.Message, x.Error.Recoverable, x.Error.GenerationId}
	case *pb.ConverseServerMessage_ResponseCommitted:
		return &ResponseCommitted{x.ResponseCommitted}
	case *pb.ConverseServerMessage_AudioClear:
		return &AudioClear{x.AudioClear}
	case *pb.ConverseServerMessage_InterruptionDetected:
		return &InterruptionDetected{x.InterruptionDetected}
	case *pb.ConverseServerMessage_InterruptionFalsePositive:
		return &InterruptionFalsePositive{x.InterruptionFalsePositive}
	case *pb.ConverseServerMessage_TurnEouPredicted:
		return &TurnEouPredicted{x.TurnEouPredicted}
	case *pb.ConverseServerMessage_TranscriptDelta:
		return &TranscriptDelta{x.TranscriptDelta}
	case *pb.ConverseServerMessage_AudioSuspend:
		return &AudioSuspend{x.AudioSuspend}
	case *pb.ConverseServerMessage_AudioResume:
		return &AudioResume{x.AudioResume}
	case *pb.ConverseServerMessage_ResponseSpokenText:
		return &ResponseSpokenText{x.ResponseSpokenText}
	case *pb.ConverseServerMessage_TurnPreview:
		return &TurnPreview{x.TurnPreview}
	case *pb.ConverseServerMessage_TurnPreviewRevoked:
		return &TurnPreviewRevoked{x.TurnPreviewRevoked}
	}
	return nil
}

func decodeRtcControlServerMessage(msg *pb.RtcControlServerMessage) Event {
	switch x := msg.Msg.(type) {
	case *pb.RtcControlServerMessage_Conversation:
		return decodeConverseServerMessage(x.Conversation)
	case *pb.RtcControlServerMessage_Attached:
		return &Attached{x.Attached}
	case *pb.RtcControlServerMessage_Answer:
		return &Answer{x.Answer}
	case *pb.RtcControlServerMessage_Candidate:
		return &Candidate{x.Candidate}
	case *pb.RtcControlServerMessage_CandidatesComplete:
		return &CandidatesComplete{x.CandidatesComplete}
	case *pb.RtcControlServerMessage_Error:
		return &SignalingError{x.Error}
	case *pb.RtcControlServerMessage_Closed:
		return &RTCClosed{x.Closed}
	case *pb.RtcControlServerMessage_BrowserEvent:
		data := json.RawMessage(x.BrowserEvent.PayloadJson)
		if !json.Valid(data) {
			return &invalidEvent{failure(Protocol, "invalid browser JSON")}
		}
		return &BrowserEvent{x.BrowserEvent.Event, data}
	case *pb.RtcControlServerMessage_Event:
		if !json.Valid([]byte(x.Event.PayloadJson)) {
			return &invalidEvent{failure(Protocol, "invalid RTC wire JSON")}
		}
		return &WireEvent{x.Event}
	}
	return nil
}
