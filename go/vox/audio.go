package vox

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/structpb"
	"io"
	"math"
	"sync"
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
	SchemaVersion           int    `json:"schema_version"`
	Status                  string `json:"status"`
	Emotions, Vocal, Sounds []Span
	Unavailable             []string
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
	if len(audio) > 64<<20 {
		return nil, failure(Protocol, "use HTTP /v1/audio/transcriptions above 64 MiB")
	}
	r, err := unary[pb.TranscribeResponse](c, ctx, "TranscriptionService/Transcribe", &pb.TranscribeRequest{Audio: audio, Model: o.Model, Language: o.Language, FormatHint: o.FormatHint, SpeechContext: o.SpeechContext, WordTimestamps: o.WordTimestamps})
	if err != nil {
		return nil, err
	}
	sc, err := speechContext(r.SpeechContext)
	if err != nil {
		return nil, err
	}
	return &Transcript{r.Model, r.Text, r.Language, r.DurationMs, r.ProcessingMs, r.Segments, sc}, nil
}

// SpeechOptions selects voice, language, tempo and JSON synthesis parameters.
type SpeechOptions struct {
	Model, Voice, Language string
	Speed                  float32
	Params                 map[string]any
}

// AudioChunk holds little-endian signed mono samples.
type AudioChunk struct {
	PCM16      []byte
	SampleRate int32
	IsFinal    bool
}

func pcm16(data []byte) ([]byte, error) {
	if len(data)%4 != 0 {
		return nil, failure(Protocol, "incomplete float32 sample")
	}
	out := make([]byte, len(data)/2)
	for i := 0; i < len(data); i += 4 {
		x := float64(math.Float32frombits(binary.LittleEndian.Uint32(data[i:])))
		if math.IsNaN(x) {
			return nil, failure(Protocol, "invalid audio sample")
		}
		value := int16(math.Round(max(-1, min(1, x)) * 32767))
		binary.LittleEndian.PutUint16(out[i/2:], uint16(value))
	}
	return out, nil
}

// AudioStream yields ordered samples until EOF. Cancel the call context to stop early.
type AudioStream struct{ s grpc.ClientStream }

// Recv converts one float32 frame to PCM16.
func (a *AudioStream) Recv() (*AudioChunk, error) {
	var r pb.AudioChunk
	if err := a.s.RecvMsg(&r); err != nil {
		return nil, receiveError(err)
	}
	data, err := pcm16(r.Audio)
	if err != nil {
		return nil, err
	}
	return &AudioChunk{data, r.SampleRate, r.IsFinal}, nil
}
func receiveError(err error) error {
	if err == io.EOF {
		return err
	}
	return rpcError(err)
}

// Synthesize streams a single text request.
func (c *Client) Synthesize(ctx context.Context, text string, o SpeechOptions) (*AudioStream, error) {
	req := &pb.SynthesizeRequest{Input: text, Model: o.Model, Language: o.Language, Voice: o.Voice, Speed: o.Speed}
	if o.Params != nil {
		v, err := structpb.NewStruct(o.Params)
		if err != nil {
			return nil, failure(Protocol, "invalid params")
		}
		req.Params = v
	}
	s, err := c.stream(ctx, "SynthesisService", "Synthesize")
	if err != nil {
		return nil, err
	}
	if err = s.SendMsg(req); err != nil {
		return nil, rpcError(err)
	}
	if err = s.CloseSend(); err != nil {
		return nil, rpcError(err)
	}
	return &AudioStream{s}, nil
}

// SynthesizeAll joins all audio at a single sample rate.
func (c *Client) SynthesizeAll(ctx context.Context, text string, o SpeechOptions) ([]byte, int32, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stream, err := c.Synthesize(ctx, text, o)
	if err != nil {
		return nil, 0, err
	}
	var data []byte
	var rate int32
	for {
		chunk, err := stream.Recv()
		if err == io.EOF && rate > 0 {
			return data, rate, nil
		}
		if err == io.EOF {
			return nil, 0, failure(Protocol, "missing audio")
		}
		if err != nil {
			return nil, 0, err
		}
		if rate != 0 && rate != chunk.SampleRate {
			return nil, 0, failure(Protocol, "sample rate changed")
		}
		rate = chunk.SampleRate
		data = append(data, chunk.PCM16...)
	}
}

// TranscriptionInput serializes writes until Finish.
type TranscriptionInput struct {
	mu   sync.Mutex
	s    grpc.ClientStream
	done bool
}

// TranscriptionEvents is the receiving side of the audio stream.
type TranscriptionEvents struct{ s grpc.ClientStream }

// StreamTranscription sends config and waits for ready before returning.
func (c *Client) StreamTranscription(ctx context.Context, config *pb.StreamConfig) (*TranscriptionInput, *TranscriptionEvents, error) {
	if config == nil {
		config = &pb.StreamConfig{}
	}
	s, err := c.stream(ctx, "StreamingService", "StreamTranscribe")
	if err != nil {
		return nil, nil, err
	}
	input := &TranscriptionInput{s: s}
	if err = input.send(&pb.StreamInput{Msg: &pb.StreamInput_Config{Config: config}}); err != nil {
		return nil, nil, err
	}
	var first pb.StreamOutput
	if err = s.RecvMsg(&first); err != nil {
		return nil, nil, rpcError(err)
	}
	if first.GetReady() == nil {
		s.CloseSend()
		if e := first.GetError(); e != nil {
			return nil, nil, failure(Protocol, redact(s.Context(), e.Message))
		}
		return nil, nil, failure(Protocol, "expected ready")
	}
	return input, &TranscriptionEvents{s}, nil
}
func (i *TranscriptionInput) send(msg *pb.StreamInput) error {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.done || i.s.Context().Err() != nil {
		return failure(Closed, "transcription ended")
	}
	if err := i.s.SendMsg(msg); err != nil {
		return rpcError(err)
	}
	if msg.GetEndOfStream() != nil {
		i.done = true
		return rpcError(i.s.CloseSend())
	}
	return nil
}

// SendPCM writes a mono frame. A zero rate uses the configured default.
func (i *TranscriptionInput) SendPCM(data []byte, rate uint32) error {
	return i.send(&pb.StreamInput{Msg: &pb.StreamInput_Audio{Audio: &pb.AudioFrame{Pcm16: data, SampleRate: rate}}})
}

// SendOpus writes an Opus packet.
func (i *TranscriptionInput) SendOpus(data []byte, rate, channels uint32) error {
	return i.send(&pb.StreamInput{Msg: &pb.StreamInput_OpusFrame{OpusFrame: &pb.OpusFrame{Data: data, SampleRate: rate, Channels: channels}}})
}

// SendEncoded writes a container-encoded frame.
func (i *TranscriptionInput) SendEncoded(data []byte, format string) error {
	return i.send(&pb.StreamInput{Msg: &pb.StreamInput_EncodedAudio{EncodedAudio: &pb.EncodedAudioFrame{Data: data, Format: format}}})
}

// Finish sends EndOfStream and closes input.
func (i *TranscriptionInput) Finish() error {
	return i.send(&pb.StreamInput{Msg: &pb.StreamInput_EndOfStream{EndOfStream: &pb.EndOfStream{}}})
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

// Recv yields speech boundaries, Partial, Final or an in-stream error message.
func (e *TranscriptionEvents) Recv() (any, error) {
	var m pb.StreamOutput
	if err := e.s.RecvMsg(&m); err != nil {
		return nil, receiveError(err)
	}
	switch v := m.Msg.(type) {
	case *pb.StreamOutput_SpeechStarted:
		return v.SpeechStarted, nil
	case *pb.StreamOutput_SpeechStopped:
		return v.SpeechStopped, nil
	case *pb.StreamOutput_Error:
		return v.Error, nil
	case *pb.StreamOutput_Transcript:
		t := v.Transcript
		part := Partial{t.Text, t.StartMs, t.EndMs}
		if t.IsPartial {
			return part, nil
		}
		sc, err := speechContext(t.SpeechContext)
		if err != nil {
			return nil, err
		}
		return Final{part, t.AudioDurationMs, t.ProcessingDurationMs, t.Model, t.EouProbability, t.Words, t.Segments, sc}, nil
	}
	return nil, failure(Protocol, "unexpected transcription event")
}
