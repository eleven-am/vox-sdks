package vox

import (
	"context"
	"encoding/binary"

	"errors"
	"io"
	"math"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/structpb"
)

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
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil, failure(Protocol, "invalid audio sample")
		}
		value := int16(math.Round(max(-1, min(1, x)) * 32767))
		binary.LittleEndian.PutUint16(out[i/2:], uint16(value))
	}
	return out, nil
}

// AudioStream yields ordered samples until Closed. Cancel the call context to stop early.
type AudioStream struct {
	s      grpc.ClientStream
	cancel context.CancelFunc
}

// Recv converts one float32 frame to PCM16.
func (a *AudioStream) Recv() (*AudioChunk, error) {
	var r pb.AudioChunk
	if err := a.s.RecvMsg(&r); err != nil {
		a.cancel()
		return nil, rpcError(err)
	}
	data, err := pcm16(r.Audio)
	if err != nil {
		a.cancel()
		return nil, err
	}
	return &AudioChunk{data, r.SampleRate, r.IsFinal}, nil
}

func completed(err error) bool {
	e, ok := err.(*Error)
	return ok && e.Kind == Closed && e.cause == io.EOF
}

// Synthesize streams a single text request.
func (c *Client) Synthesize(ctx context.Context, text string, o SpeechOptions) (*AudioStream, error) {
	req := &pb.SynthesizeRequest{Input: text, Model: o.Model, Language: o.Language, Voice: o.Voice, Speed: o.Speed}
	if o.Params != nil {
		v, err := structpb.NewStruct(o.Params)
		if err != nil {
			return nil, errors.New("invalid params")
		}
		req.Params = v
	}
	s, err := c.open(ctx, rpcSynthesisServiceSynthesize)
	if err != nil {
		return nil, err
	}
	if err = s.finish(req); err != nil {
		s.cancel()
		return nil, err
	}
	return &AudioStream{s.stream, s.cancel}, nil
}

// Audio contains signed little-endian PCM16 and its sample rate.
type Audio struct {
	PCM16      []byte
	SampleRate int32
}

// SynthesizeAll joins all audio at a single sample rate.
func (c *Client) SynthesizeAll(ctx context.Context, text string, o SpeechOptions) (Audio, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stream, err := c.Synthesize(ctx, text, o)
	if err != nil {
		return Audio{}, err
	}
	var data []byte
	var rate int32
	for {
		chunk, err := stream.Recv()
		if completed(err) && rate > 0 {
			return Audio{data, rate}, nil
		}
		if completed(err) {
			return Audio{}, failure(Protocol, "missing audio")
		}
		if err != nil {
			return Audio{}, err
		}
		if rate != 0 && rate != chunk.SampleRate {
			return Audio{}, failure(Protocol, "sample rate changed")
		}
		rate = chunk.SampleRate
		data = append(data, chunk.PCM16...)
	}
}
