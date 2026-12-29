package vox

import (
	"bytes"
	"io"
	"testing"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func fakeSpeech(s grpc.ServerStream) error {
	var request pb.SynthesizeRequest
	if err := s.RecvMsg(&request); err != nil {
		return err
	}
	format := request.Format
	if format == pb.SpeechFormat_SPEECH_FORMAT_PCM {
		return s.SendMsg(&pb.AudioChunk{Audio: []byte{0, 0, 0, 63}, SampleRate: 24000, IsFinal: true})
	}
	if request.Input == "old" {
		format = 0
	}
	chunk := &pb.AudioChunk{Audio: []byte{0xff, 0, 2}, SampleRate: 24000, Format: format}
	if err := s.SendMsg(chunk); err != nil {
		return err
	}
	if request.Input == "missing" {
		return nil
	}
	if request.Input == "wrong" {
		chunk.Format = 99
	}
	chunk.Audio = []byte{3}
	chunk.IsFinal = true
	if err := s.SendMsg(chunk); err != nil {
		return err
	}
	switch request.Input {
	case "late":
		return status.Error(codes.Unavailable, "interrupted")
	case "extra":
		return s.SendMsg(chunk)
	}
	return nil
}

func TestEncodedBytes(t *testing.T) {
	c := fixture(t)
	for _, format := range []EncodedFormat{MP3, Opus} {
		data, err := c.SynthesizeFile(t.Context(), "hi", format, SpeechOptions{})
		must(t, err)
		if !bytes.Equal(data, []byte{0xff, 0, 2, 3}) {
			t.Fatalf("%v got %x want ff000203", format, data)
		}
	}
}

func TestEncodedFinal(t *testing.T) {
	stream, err := fixture(t).SynthesizeEncoded(t.Context(), "hi", MP3, SpeechOptions{})
	must(t, err)
	first, err := stream.Recv()
	must(t, err)
	if first.IsFinal || first.SampleRate != 24000 {
		t.Fatalf("first got %+v want nonfinal at 24000", first)
	}
	last, err := stream.Recv()
	must(t, err)
	if !last.IsFinal {
		t.Fatalf("last got %+v want final", last)
	}
	if _, err = stream.Recv(); err != io.EOF {
		t.Fatalf("after final got %v want EOF", err)
	}
	_, err = stream.Recv()
	wantKind(t, "after EOF", err, Closed)
}

func TestEncodedFailures(t *testing.T) {
	c := fixture(t)
	for input, want := range map[string]Kind{"old": Protocol, "wrong": Protocol, "missing": Protocol, "extra": Protocol, "late": RPC} {
		data, err := c.SynthesizeFile(t.Context(), input, MP3, SpeechOptions{})
		wantKind(t, input, err, want)
		if data != nil {
			t.Fatalf("%s got %x want no partial file", input, data)
		}
	}
}

func TestEncodedLateStatusHidesFinal(t *testing.T) {
	stream, err := fixture(t).SynthesizeEncoded(t.Context(), "late", MP3, SpeechOptions{})
	must(t, err)
	_, err = stream.Recv()
	must(t, err)
	chunk, err := stream.Recv()
	wantKind(t, "late", err, RPC)
	if chunk != nil {
		t.Fatalf("late got %+v want no final", chunk)
	}
}
