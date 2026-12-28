package vox

import (
	"encoding/json"
	"github.com/eleven-am/vox-sdks/go/vox/pb"
)

func scopedPayload(value any, id string) (map[string]json.RawMessage, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	var obj map[string]json.RawMessage
	if err = json.Unmarshal(data, &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		return nil, failure(Protocol, "expected an RTC object")
	}
	obj["session_id"], err = json.Marshal(id)
	return obj, err
}

func browserPolicy(p *pb.ConversationTurnPolicy) any {
	if p == nil {
		return nil
	}
	return map[string]any{"allow_interrupt_while_speaking": p.AllowInterruptWhileSpeaking, "partial_interrupts": p.PartialInterrupts}
}

func (r *relay) conversation(e ConversationEvent) error {
	switch v := e.(type) {
	case *ConversationError:
		return r.send("", "error", map[string]any{"code": v.Code, "message": v.Message, "recoverable": v.Recoverable, "generation_id": v.GenerationID})
	case *StateChanged:
		return r.send("", "turn.state_changed", map[string]any{"state": v.State, "previous_state": v.PreviousState})
	case *TranscriptDone:
		return r.send("", "conversation.item.input_audio_transcription.completed", map[string]any{"transcript": v.Transcript, "language": v.Language, "start_ms": v.StartMS, "end_ms": v.EndMS, "words": v.Words, "eou_probability": v.EOUProbability, "preview_id": v.PreviewID, "speech_context": v.SpeechContext, "entities": []string{}, "topics": []string{}})
	case *SessionCreated:
		session := map[string]any{"stt_model": v.SttModel, "tts_model": v.TtsModel, "voice": v.Voice, "language": v.Language, "sample_rate": v.SampleRate, "output_sample_rate": v.SampleRate, "output_audio_format": "pcm16", "vad_backend": v.VadBackend, "turn_profile": v.TurnProfile, "turn_detector": v.TurnDetector, "turn_previews": v.TurnPreviews, "turn_policy": browserPolicy(v.Policy), "include_word_timestamps": r.call.recognition.Load()&timestampsOption != 0, "speech_context": r.call.recognition.Load()&contextOption != 0}
		return r.send("", "session.created", map[string]any{"session": session})
	case *SpeechStarted:
		return r.send("", "input_audio_buffer.speech_started", v.ConversationSpeechStarted)
	case *SpeechStopped:
		return r.send("", "input_audio_buffer.speech_stopped", v.ConversationSpeechStopped)
	case *TranscriptDelta:
		return r.send("", "conversation.item.input_audio_transcription.delta", v.ConversationTranscriptDelta)
	case *TurnPreview:
		return r.send("", "turn.preview", v.ConversationTurnPreview)
	case *TurnPreviewRevoked:
		return r.send("", "turn.preview.revoked", v.ConversationTurnPreviewRevoked)
	case *TurnEouPredicted:
		return r.send("", "turn.eou.predicted", v.ConversationTurnEouPredicted)
	case *ResponseCreated:
		return r.send("", "response.created", v.ConversationResponseCreated)
	case *ResponseCommitted:
		return r.send("", "response.committed", v.ConversationResponseCommitted)
	case *ResponseDone:
		return r.send("", "response.done", v.ConversationResponseDone)
	case *ResponseCancelled:
		return r.send("", "response.cancelled", v.ConversationResponseCancelled)
	case *ResponseSpokenText:
		return r.send("", "response.spoken_text.resolved", v.ConversationResponseSpokenText)
	case *AudioClear:
		return r.send("", "response.audio.clear", v.ConversationAudioClear)
	case *AudioSuspend:
		return r.send("", "response.audio.suspend", v.ConversationAudioSuspend)
	case *AudioResume:
		return r.send("", "response.audio.resume", v.ConversationAudioResume)
	case *InterruptionDetected:
		return r.send("", "interruption.detected", v.ConversationInterruptionDetected)
	case *InterruptionFalsePositive:
		return r.send("", "interruption.false_positive", v.ConversationInterruptionFalsePositive)

	}
	return nil
}
