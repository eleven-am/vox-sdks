package vox

import (
	"context"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"
)

const (
	sessionCreatedTimeout = 5 * time.Second
	attachTimeout         = 10 * time.Second
	closeTimeout          = 5 * time.Second
	speakStartTimeout     = 10 * time.Second
)

type sender struct {
	stream  grpc.ClientStream
	cancel  context.CancelFunc
	sendMu  sync.Mutex
	closing bool
}

func (s *sender) inputClosed() bool {
	return s.closing || s.stream.Context().Err() != nil
}

func (s *sender) send(msg proto.Message) error {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	return s.sendLocked(msg)
}

func (s *sender) sendLocked(msg proto.Message) error {
	if s.inputClosed() {
		return failure(Closed, "stream ended")
	}
	return rpcError(s.stream.SendMsg(msg))
}

func (s *sender) finish(last proto.Message) error {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	if s.inputClosed() {
		return failure(Closed, "stream ended")
	}
	s.closing = true
	if last != nil {
		if err := s.stream.SendMsg(last); err != nil {
			return rpcError(err)
		}
	}
	return rpcError(s.stream.CloseSend())
}

func (c *Client) open(ctx context.Context, method streamMethod) (*sender, error) {
	ctx, cancel := context.WithCancel(ctx)
	stream, err := c.stream(ctx, method)
	if err != nil {
		cancel()
		return nil, err
	}
	return &sender{stream: stream, cancel: cancel}, nil
}

func (s *sender) handshake(first proto.Message, limit time.Duration, ack func() error) error {
	result := make(chan error, 1)
	go func() {
		if err := s.send(first); err != nil {
			result <- err
			return
		}
		result <- ack()
	}()
	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case err := <-result:
		if err != nil {
			s.cancel()
		}
		return err
	case <-timer.C:
		s.cancel()
		return failure(Timeout, "session handshake")
	}
}
