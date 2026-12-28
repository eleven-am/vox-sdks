package vox

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/protobuf/types/known/structpb"
)

// Span identifies a labeled interval in milliseconds.
type Span struct {
	Label   string   `json:"label"`
	StartMS int64    `json:"start_ms"`
	EndMS   int64    `json:"end_ms"`
	Score   *float64 `json:"score,omitempty"`
}

// SpeechContext contains optional v2 analysis tracks.
type SpeechContext struct {
	SchemaVersion int      `json:"schema_version"`
	Status        string   `json:"status"`
	Emotions      []Span   `json:"emotions,omitempty"`
	Vocal         []Span   `json:"vocal,omitempty"`
	Sounds        []Span   `json:"sounds,omitempty"`
	Unavailable   []string `json:"unavailable,omitempty"`
}

func speechContext(v *structpb.Struct) (*SpeechContext, error) {
	if v == nil {
		return nil, nil
	}
	var sc SpeechContext
	data, err := json.Marshal(v)
	if err != nil || json.Unmarshal(data, &sc) != nil || sc.SchemaVersion != 2 || sc.Status == "" {
		return nil, failure(Protocol, "invalid speech context")
	}
	return &sc, nil
}

// TranscribeOptions selects recognition hints and output detail.
type TranscribeOptions struct {
	Model, Language, FormatHint   string
	WordTimestamps, SpeechContext bool
}

// Transcript holds the supported unary recognition result.
type Transcript struct {
	Model, Text, Language    string
	DurationMS, ProcessingMS int32
	Segments                 []*pb.TranscriptSegment
	SpeechContext            *SpeechContext
}

// Transcribe recognizes a recording up to 64 MiB.
func (c *Client) Transcribe(ctx context.Context, audio []byte, o TranscribeOptions) (*Transcript, error) {
	if len(audio) > maxRecordingBytes {
		return nil, errors.New("use HTTP /v1/audio/transcriptions above 64 MiB")
	}
	r, err := c.rpcTranscriptionServiceTranscribe(ctx, &pb.TranscribeRequest{Audio: audio, Model: o.Model, Language: o.Language, FormatHint: o.FormatHint, SpeechContext: o.SpeechContext, WordTimestamps: o.WordTimestamps})
	if err != nil {
		return nil, err
	}
	sc, err := speechContext(r.SpeechContext)
	if err != nil {
		return nil, err
	}
	return &Transcript{r.Model, r.Text, r.Language, r.DurationMs, r.ProcessingMs, r.Segments, sc}, nil
}

// TranscriptionInput serializes writes until Finish.
type TranscriptionInput struct{ *sender }

// TranscriptionEvents is the receiving side of the audio stream.
type TranscriptionEvents struct{ *sender }

// StreamOptions selects transcription input format, partial cadence and analysis.
type StreamOptions struct {
	Language, Model                                string
	SampleRate, PartialWindowMS, PartialStrideMS   uint32
	Partials, IncludeWordTimestamps, SpeechContext bool
	Temperature                                    float32
}

func (o StreamOptions) message() *pb.StreamInput {
	config := &pb.StreamConfig{Language: o.Language, Model: o.Model, SampleRate: o.SampleRate, PartialWindowMs: o.PartialWindowMS, PartialStrideMs: o.PartialStrideMS, Partials: o.Partials, IncludeWordTimestamps: o.IncludeWordTimestamps, SpeechContext: o.SpeechContext, Temperature: o.Temperature}
	return &pb.StreamInput{Msg: &pb.StreamInput_Config{Config: config}}
}

// StreamTranscription waits up to five seconds for Ready before exposing either handle.
func (c *Client) StreamTranscription(ctx context.Context, o StreamOptions) (*TranscriptionInput, *TranscriptionEvents, error) {
	if err := validateRate(o.SampleRate); err != nil {
		return nil, nil, err
	}
	s, err := c.open(ctx, rpcStreamingServiceStreamTranscribe)
	if err != nil {
		return nil, nil, err
	}
	err = s.handshake(o.message(), sessionCreatedTimeout, func() error {
		var first pb.StreamOutput
		for first.Msg == nil {
			if err := s.stream.RecvMsg(&first); err != nil {
				return rpcError(err)
			}
		}
		if e := first.GetError(); e != nil {
			return Rejected{Message: e.Message}
		}
		if first.GetReady() == nil {
			return failure(Protocol, "expected ready")
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	return &TranscriptionInput{s}, &TranscriptionEvents{s}, nil
}

func validateRate(rate uint32) error {
	if rate != 0 && (rate < 8000 || rate > 48000) {
		return errors.New("expected PCM at 8000 to 48000 Hz")
	}
	return nil
}

// SendPCM writes a mono frame. A zero rate uses the configured default.
func (i *TranscriptionInput) SendPCM(data []byte, rate uint32) error {
	if err := validateRate(rate); err != nil {
		return err
	}
	return i.send(&pb.StreamInput{Msg: &pb.StreamInput_Audio{Audio: &pb.AudioFrame{Pcm16: data, SampleRate: rate}}})
}

const maxOpusPacketBytes = 1275

// SendOpus writes an Opus packet.
func (i *TranscriptionInput) SendOpus(data []byte, rate, channels uint32) error {
	if len(data) == 0 || len(data) > maxOpusPacketBytes || channels > 2 {
		return errors.New("invalid Opus packet size or channel count")
	}
	switch rate {
	case 0, 8000, 12000, 16000, 24000, 48000:
	default:
		return errors.New("unsupported Opus sample rate")
	}
	return i.send(&pb.StreamInput{Msg: &pb.StreamInput_OpusFrame{OpusFrame: &pb.OpusFrame{Data: data, SampleRate: rate, Channels: channels}}})
}

// SendEncoded writes a container-encoded frame.
func (i *TranscriptionInput) SendEncoded(data []byte, format string) error {
	return i.send(&pb.StreamInput{Msg: &pb.StreamInput_EncodedAudio{EncodedAudio: &pb.EncodedAudioFrame{Data: data, Format: format}}})
}

// Finish sends EndOfStream and closes input.
func (i *TranscriptionInput) Finish() error {
	return i.finish(&pb.StreamInput{Msg: &pb.StreamInput_EndOfStream{EndOfStream: &pb.EndOfStream{}}})
}

// Partial is a provisional transcript interval.
type Partial struct {
	Text           string
	StartMS, EndMS uint32
}

// Final adds timing and context to a committed interval.
type Final struct {
	Partial
	AudioDurationMS, ProcessingDurationMS uint32
	Model                                 string
	EOUProbability                        *float32
	Words                                 []*pb.WordTimestamp
	Segments                              []*pb.TranscriptSegment
	SpeechContext                         *SpeechContext
}

// TranscriptionEvent is one boundary, transcript or error from recognition.
type TranscriptionEvent interface{ transcriptionEvent() }

// SpeechStartedAt marks the start of an utterance in milliseconds.
type SpeechStartedAt struct{ MS uint32 }

// SpeechStoppedAt marks the end of an utterance in milliseconds.
type SpeechStoppedAt struct{ MS uint32 }

// TranscriptionError carries an in-stream recognition failure.
type TranscriptionError struct{ Message string }

func (SpeechStartedAt) transcriptionEvent() {}

func (SpeechStoppedAt) transcriptionEvent() {}

func (TranscriptionError) transcriptionEvent() {}

func (Partial) transcriptionEvent() {}

func (Final) transcriptionEvent() {}

// Recv yields speech boundaries, Partial, Final or an in-stream error message.
// Normal completion returns io.EOF once. Later reads return Closed.
func (e *TranscriptionEvents) Recv() (TranscriptionEvent, error) {
	var m pb.StreamOutput
	for m.Msg == nil {
		if err := e.stream.RecvMsg(&m); err != nil {
			e.cancel()
			return nil, receiveError(err)
		}
	}
	switch v := m.Msg.(type) {
	case *pb.StreamOutput_SpeechStarted:
		return SpeechStartedAt{v.SpeechStarted.TimestampMs}, nil
	case *pb.StreamOutput_SpeechStopped:
		return SpeechStoppedAt{v.SpeechStopped.TimestampMs}, nil
	case *pb.StreamOutput_Error:
		return TranscriptionError{v.Error.Message}, nil
	case *pb.StreamOutput_Transcript:
		t := v.Transcript
		part := Partial{t.Text, t.StartMs, t.EndMs}
		if t.IsPartial {
			return part, nil
		}
		sc, err := speechContext(t.SpeechContext)
		if err != nil {
			e.cancel()
			return nil, err
		}
		return Final{part, t.AudioDurationMs, t.ProcessingDurationMs, t.Model, t.EouProbability, t.Words, t.Segments, sc}, nil
	}
	e.cancel()
	return nil, failure(Protocol, "unexpected transcription event")
}
