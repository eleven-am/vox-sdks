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

// Event contains exactly one payload, or Err on stream failure.
type Event struct {
	Err                       error
	SessionCreated            *pb.ConversationSessionCreated
	SpeechStarted             *pb.ConversationSpeechStarted
	SpeechStopped             *pb.ConversationSpeechStopped
	TranscriptDone            *TranscriptDone
	ResponseCreated           *pb.ConversationResponseCreated
	AudioDelta                *pb.ConversationAudioDelta
	ResponseDone              *pb.ConversationResponseDone
	ResponseCancelled         *pb.ConversationResponseCancelled
	StateChanged              *StateChanged
	Error                     *ConversationError
	ResponseCommitted         *pb.ConversationResponseCommitted
	AudioClear                *pb.ConversationAudioClear
	InterruptionDetected      *pb.ConversationInterruptionDetected
	InterruptionFalsePositive *pb.ConversationInterruptionFalsePositive
	TurnEouPredicted          *pb.ConversationTurnEouPredicted
	TranscriptDelta           *pb.ConversationTranscriptDelta
	AudioSuspend              *pb.ConversationAudioSuspend
	AudioResume               *pb.ConversationAudioResume
	ResponseSpokenText        *pb.ConversationResponseSpokenText
	TurnPreview               *pb.ConversationTurnPreview
	TurnPreviewRevoked        *pb.ConversationTurnPreviewRevoked
	Attached                  *pb.RtcSessionAttached
	Answer                    *pb.RtcControlAnswer
	Candidate                 *pb.RtcIceCandidate
	CandidatesComplete        *pb.RtcIceCandidatesComplete
	SignalingError            *pb.RtcSignalingError
	Closed                    *pb.RtcControlClosed
	BrowserEvent              *BrowserEvent
	Wire                      *pb.RtcWireEvent
}

func decodeConverseServerMessage(msg *pb.ConverseServerMessage) Event {
	switch x := msg.Msg.(type) {
	case *pb.ConverseServerMessage_SessionCreated:
		return Event{SessionCreated: x.SessionCreated}
	case *pb.ConverseServerMessage_SpeechStarted:
		return Event{SpeechStarted: x.SpeechStarted}
	case *pb.ConverseServerMessage_SpeechStopped:
		return Event{SpeechStopped: x.SpeechStopped}
	case *pb.ConverseServerMessage_TranscriptDone:
		t := x.TranscriptDone
		sc, err := speechContext(t.SpeechContext)
		if err != nil {
			return Event{Err: err}
		}
		return Event{TranscriptDone: &TranscriptDone{t.Transcript, t.Language, t.StartMs, t.EndMs, t.EouProbability, t.Words, sc, t.PreviewId}}
	case *pb.ConverseServerMessage_ResponseCreated:
		return Event{ResponseCreated: x.ResponseCreated}
	case *pb.ConverseServerMessage_AudioDelta:
		return Event{AudioDelta: x.AudioDelta}
	case *pb.ConverseServerMessage_ResponseDone:
		return Event{ResponseDone: x.ResponseDone}
	case *pb.ConverseServerMessage_ResponseCancelled:
		return Event{ResponseCancelled: x.ResponseCancelled}
	case *pb.ConverseServerMessage_StateChanged:
		return Event{StateChanged: &StateChanged{State(x.StateChanged.State), State(x.StateChanged.PreviousState)}}
	case *pb.ConverseServerMessage_Error:
		return Event{Error: &ConversationError{ErrorCode(x.Error.Code), x.Error.Message, x.Error.Recoverable, x.Error.GenerationId}}
	case *pb.ConverseServerMessage_ResponseCommitted:
		return Event{ResponseCommitted: x.ResponseCommitted}
	case *pb.ConverseServerMessage_AudioClear:
		return Event{AudioClear: x.AudioClear}
	case *pb.ConverseServerMessage_InterruptionDetected:
		return Event{InterruptionDetected: x.InterruptionDetected}
	case *pb.ConverseServerMessage_InterruptionFalsePositive:
		return Event{InterruptionFalsePositive: x.InterruptionFalsePositive}
	case *pb.ConverseServerMessage_TurnEouPredicted:
		return Event{TurnEouPredicted: x.TurnEouPredicted}
	case *pb.ConverseServerMessage_TranscriptDelta:
		return Event{TranscriptDelta: x.TranscriptDelta}
	case *pb.ConverseServerMessage_AudioSuspend:
		return Event{AudioSuspend: x.AudioSuspend}
	case *pb.ConverseServerMessage_AudioResume:
		return Event{AudioResume: x.AudioResume}
	case *pb.ConverseServerMessage_ResponseSpokenText:
		return Event{ResponseSpokenText: x.ResponseSpokenText}
	case *pb.ConverseServerMessage_TurnPreview:
		return Event{TurnPreview: x.TurnPreview}
	case *pb.ConverseServerMessage_TurnPreviewRevoked:
		return Event{TurnPreviewRevoked: x.TurnPreviewRevoked}
	}
	return Event{Err: failure(Protocol, "unknown event")}
}
func decodeRtcControlServerMessage(msg *pb.RtcControlServerMessage) Event {
	switch x := msg.Msg.(type) {
	case *pb.RtcControlServerMessage_Conversation:
		return decodeConverseServerMessage(x.Conversation)
	case *pb.RtcControlServerMessage_Attached:
		return Event{Attached: x.Attached}
	case *pb.RtcControlServerMessage_Answer:
		return Event{Answer: x.Answer}
	case *pb.RtcControlServerMessage_Candidate:
		return Event{Candidate: x.Candidate}
	case *pb.RtcControlServerMessage_CandidatesComplete:
		return Event{CandidatesComplete: x.CandidatesComplete}
	case *pb.RtcControlServerMessage_Error:
		return Event{SignalingError: x.Error}
	case *pb.RtcControlServerMessage_Closed:
		return Event{Closed: x.Closed}
	case *pb.RtcControlServerMessage_BrowserEvent:
		data := json.RawMessage(x.BrowserEvent.PayloadJson)
		if !json.Valid(data) {
			return Event{Err: failure(Protocol, "invalid browser JSON")}
		}
		return Event{BrowserEvent: &BrowserEvent{x.BrowserEvent.Event, data}}
	case *pb.RtcControlServerMessage_Event:
		return Event{Wire: x.Event}
	}
	return Event{Err: failure(Protocol, "unknown event")}
}
