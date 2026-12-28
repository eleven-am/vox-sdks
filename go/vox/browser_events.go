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
	for key, value := range obj {
		if string(value) == "null" && key != "candidate" && key != "payload" {
			delete(obj, key)
		}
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
		return r.send("", "error", map[string]any{"code": v.Code, "message": v.Message, "recoverable": v.Recoverable, "generation_id": optionalString(v.GenerationID)})
	case *StateChanged:
		return r.send("", "turn.state_changed", map[string]any{"state": v.State, "previous_state": v.PreviousState})
	case *TranscriptDone:
		return r.send("", "conversation.item.input_audio_transcription.completed", transcriptPayload(v))
	case *SessionCreated:
		session := map[string]any{"stt_model": v.SttModel, "tts_model": v.TtsModel, "voice": v.Voice, "language": v.Language, "sample_rate": v.SampleRate, "output_sample_rate": v.SampleRate, "output_audio_format": "pcm16", "vad_backend": v.VadBackend, "turn_profile": v.TurnProfile, "turn_detector": v.TurnDetector, "turn_previews": v.TurnPreviews, "turn_policy": browserPolicy(v.Policy), "include_word_timestamps": v.recognition.timestamps, "speech_context": v.recognition.speechContext}
		return r.send("", "session.created", map[string]any{"session": session})
	case *SpeechStarted:
		return r.send("", "input_audio_buffer.speech_started", map[string]any{"timestamp_ms": v.TimestampMs})
	case *SpeechStopped:
		return r.send("", "input_audio_buffer.speech_stopped", map[string]any{"timestamp_ms": v.TimestampMs})
	case *TranscriptDelta:
		return r.send("", "conversation.item.input_audio_transcription.delta", map[string]any{"delta": v.Delta, "start_ms": v.StartMs, "end_ms": v.EndMs})
	case *TurnPreview:
		return r.send("", "turn.preview", map[string]any{"preview_id": v.PreviewId, "transcript": v.Transcript, "start_ms": v.StartMs, "end_ms": v.EndMs})
	case *TurnPreviewRevoked:
		return r.send("", "turn.preview.revoked", map[string]any{"preview_id": v.PreviewId})
	case *TurnEouPredicted:
		return r.send("", "turn.eou.predicted", map[string]any{"probability": v.Probability, "threshold": v.Threshold, "decision": v.Decision, "action": v.Action, "delay_ms": v.DelayMs, "turn_detector": v.TurnDetector, "start_ms": v.StartMs, "end_ms": v.EndMs})
	case *ResponseCreated:
		return r.send("", "response.created", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "supersedes_generation_id": optionalString(v.SupersedesGenerationId), "output": responseOutput(v.Output)})
	case *ResponseCommitted:
		return r.send("", "response.committed", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId)})
	case *ResponseDone:
		return r.send("", "response.done", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId)})
	case *ResponseCancelled:
		return r.send("", "response.cancelled", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "reason": v.Reason, "superseded_by_generation_id": optionalString(v.SupersededByGenerationId)})
	case *ResponseSpokenText:
		return r.send("", "response.spoken_text.resolved", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "spoken_text": v.SpokenText, "partial_status": v.PartialStatus, "played_audio_ms": v.PlayedAudioMs})
	case *AudioClear:
		return r.send("", "response.audio.clear", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "reason": optionalString(v.Reason), "superseded_by_generation_id": optionalString(v.SupersededByGenerationId)})
	case *AudioSuspend:
		return r.send("", "response.audio.suspend", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "candidate_id": v.CandidateId})
	case *AudioResume:
		return r.send("", "response.audio.resume", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "candidate_id": v.CandidateId})
	case *InterruptionDetected:
		return r.send("", "interruption.detected", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "vad_active_ms": v.VadActiveMs, "partial_transcript": v.PartialTranscript})
	case *InterruptionFalsePositive:
		return r.send("", "interruption.false_positive", map[string]any{"response_id": v.ResponseId, "generation_id": optionalString(v.GenerationId), "vad_active_ms": v.VadActiveMs, "partial_transcript": v.PartialTranscript, "reason": optionalString(v.Reason)})

	}
	return nil
}

func optionalString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func responseOutput(o *pb.ConversationResponseOutput) any {
	if o == nil {
		return nil
	}
	payload := map[string]any{"model": o.Model, "language": o.Language, "speed": o.Speed, "params": o.Params.AsMap()}
	if o.Voice != nil {
		payload["voice"] = *o.Voice
	}
	return payload
}

func transcriptPayload(v *TranscriptDone) map[string]any {
	payload := map[string]any{"transcript": v.Transcript, "language": v.Language, "start_ms": v.StartMS, "end_ms": v.EndMS, "eou_probability": v.EOUProbability, "preview_id": v.PreviewID, "speech_context": v.SpeechContext, "entities": []string{}, "topics": []string{}}
	if len(v.Words) > 0 {
		words := make([]map[string]any, 0, len(v.Words))
		for _, word := range v.Words {
			item := map[string]any{"word": word.Word, "start_ms": word.StartMs, "end_ms": word.EndMs}
			if word.Confidence != nil {
				item["confidence"] = *word.Confidence
			}
			words = append(words, item)
		}
		payload["words"] = words
	}
	return payload
}
