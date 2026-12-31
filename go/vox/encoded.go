package vox

import (
	"context"
	"errors"
	"io"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
)

// EncodedFormat selects MP3 or Opus. Other values fail before the RPC opens.
type EncodedFormat int32

const (
	// MP3 requests an MPEG audio stream.
	MP3 EncodedFormat = EncodedFormat(pb.SpeechFormat_SPEECH_FORMAT_MP3)
	// Opus requests Opus packets in an Ogg container.
	Opus EncodedFormat = EncodedFormat(pb.SpeechFormat_SPEECH_FORMAT_OPUS)
)

// EncodedChunk carries part of one encoded audio file.
type EncodedChunk struct {
	// Data holds encoded bytes in stream order. A chunk may split a frame.
	Data []byte
	// SampleRate is the decoder sample rate in Hz.
	SampleRate int32
	// IsFinal is true only on the last chunk, which Recv returns after the RPC ends successfully.
	IsFinal bool
}

type encodedState uint8

const (
	awaitingFinal encodedState = iota
	finalDelivered
	ended
)

// EncodedStream reads one encoded file. Cancel the request context to stop early.
type EncodedStream struct {
	state  encodedState
	source *sender
	format pb.SpeechFormat
}

// SynthesizeEncoded streams MP3 or Ogg Opus and checks the format on every chunk.
func (c *Client) SynthesizeEncoded(ctx context.Context, text string, format EncodedFormat, o SpeechOptions) (*EncodedStream, error) {
	if format != MP3 && format != Opus {
		return nil, errors.New("expected MP3 or Opus")
	}
	source, err := c.startSpeech(ctx, text, o, pb.SpeechFormat(format))
	if err != nil {
		return nil, err
	}
	return &EncodedStream{source: source, format: pb.SpeechFormat(format)}, nil
}

// Recv exposes the final chunk only after OK trailers, then returns io.EOF once.
// A malformed stream returns Protocol and a server failure returns RPC.
// Cancellation and reads after EOF or failure return Closed.
func (s *EncodedStream) Recv() (*EncodedChunk, error) {
	switch s.state {
	case ended:
		return nil, failure(Closed, "stream ended")
	case finalDelivered:
		s.state = ended
		return nil, io.EOF
	}
	chunk, err := s.read()
	if err != nil {
		s.source.cancel()
		s.state = ended
		return nil, err
	}
	if chunk.IsFinal {
		s.source.cancel()
		s.state = finalDelivered
	}
	return chunk, nil
}

func (s *EncodedStream) read() (*EncodedChunk, error) {
	var r pb.AudioChunk
	err := s.source.stream.RecvMsg(&r)
	if err == io.EOF {
		return nil, failure(Protocol, "missing final audio chunk")
	}
	if err != nil {
		return nil, receiveError(err)
	}
	if r.Format != s.format {
		return nil, failure(Protocol, "unexpected speech format")
	}
	if r.IsFinal {
		if err := s.confirmEnd(); err != nil {
			return nil, err
		}
	}
	return &EncodedChunk{Data: r.Audio, SampleRate: r.SampleRate, IsFinal: r.IsFinal}, nil
}

func (s *EncodedStream) confirmEnd() error {
	err := s.source.stream.RecvMsg(new(pb.AudioChunk))
	switch err {
	case io.EOF:
		return nil
	case nil:
		return failure(Protocol, "audio after final chunk")
	default:
		return receiveError(err)
	}
}

// SynthesizeFile returns a complete file or an error without partial bytes.
func (c *Client) SynthesizeFile(ctx context.Context, text string, format EncodedFormat, o SpeechOptions) ([]byte, error) {
	stream, err := c.SynthesizeEncoded(ctx, text, format, o)
	if err != nil {
		return nil, err
	}
	var data []byte
	for {
		chunk, err := stream.Recv()
		if err != nil {
			return nil, err
		}
		data = append(data, chunk.Data...)
		if chunk.IsFinal {
			return data, nil
		}
	}
}
