// Package vox connects trusted backends to the Vox gRPC speech service.
package vox

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/url"
	"strings"
	"sync/atomic"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

// TokenSource resolves a raw access token with the current call's cancellation context.
type TokenSource func(context.Context) (string, error)

const (
	maxRecordingBytes = 64 << 20
	maxMessageBytes   = maxRecordingBytes + (1 << 20)
)

// Client shares one gRPC connection across calls.
type Client struct {
	conn   *grpc.ClientConn
	source TokenSource
	closed atomic.Bool
}

// NewClient uses system roots for HTTPS. Only open loopback accepts a nil source.
func NewClient(endpoint string, source TokenSource) (*Client, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.TrimSuffix(u.Path, "/") != "" {
		return nil, errors.New("expected an endpoint origin")
	}
	if source == nil && u.Hostname() != "localhost" && !net.ParseIP(u.Hostname()).IsLoopback() {
		return nil, errors.New("missing token source")
	}
	var creds credentials.TransportCredentials
	port := u.Port()
	switch u.Scheme {
	case "https":
		creds = credentials.NewTLS(&tls.Config{MinVersion: tls.VersionTLS12})
		if port == "" {
			port = "443"
		}
	case "http":
		creds = insecure.NewCredentials()
		if port == "" {
			port = "80"
		}
	default:
		return nil, errors.New("expected http or https")
	}
	conn, err := grpc.NewClient(net.JoinHostPort(u.Hostname(), port), grpc.WithTransportCredentials(creds), grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(maxMessageBytes), grpc.MaxCallSendMsgSize(maxMessageBytes)))
	if err != nil {
		return nil, rpcError(err)
	}
	return &Client{conn: conn, source: source}, nil
}

// Close releases all calls and the underlying connection.
func (c *Client) Close() error {
	c.closed.Store(true)
	return rpcError(c.conn.Close())
}

func (c *Client) authorize(ctx context.Context) (context.Context, error) {
	md, _ := metadata.FromOutgoingContext(ctx)
	md.Delete("authorization")
	if c.source != nil {
		token, err := c.source(ctx)
		if err != nil {
			return nil, &Error{Kind: TokenUnavailable, cause: err}
		}
		if token == "" || strings.IndexFunc(token, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
			return nil, failure(InvalidToken, "expected visible ASCII")
		}
		if md == nil {
			md = metadata.MD{}
		}
		md.Set("authorization", "Bearer "+token)
	}
	return metadata.NewOutgoingContext(ctx, md), nil
}

func unary[T any](c *Client, ctx context.Context, method string, req proto.Message) (*T, error) {
	ctx, err := c.authorize(ctx)
	if err != nil {
		return nil, err
	}
	out := new(T)
	if err = c.conn.Invoke(ctx, method, req, out); err != nil {
		return nil, rpcError(cleanStatus(ctx, err))
	}
	return out, nil
}

type streamMethod struct {
	path string
	desc grpc.StreamDesc
}

func (c *Client) stream(ctx context.Context, method streamMethod) (grpc.ClientStream, error) {
	ctx, err := c.authorize(ctx)
	if err != nil {
		return nil, err
	}
	s, err := c.conn.NewStream(ctx, &method.desc, method.path)
	if err != nil {
		return nil, rpcError(cleanStatus(ctx, err))
	}
	return &safeStream{s, ctx, &c.closed}, nil
}

// Health reads server readiness.
func (c *Client) Health(ctx context.Context) (*pb.HealthResponse, error) {
	return c.rpcHealthServiceHealth(ctx, &pb.HealthRequest{})
}

// ListModels returns available engines.
func (c *Client) ListModels(ctx context.Context) (*pb.ListModelsResponse, error) {
	return c.rpcModelServiceList(ctx, &pb.ListModelsRequest{})
}

// ShowModel retrieves a model's configuration and layers.
func (c *Client) ShowModel(ctx context.Context, name string) (*pb.ShowResponse, error) {
	return c.rpcModelServiceShow(ctx, &pb.ShowRequest{Name: name})
}

// ListVoices filters by model or lists all voices for an empty model.
func (c *Client) ListVoices(ctx context.Context, model string) (*pb.ListVoicesResponse, error) {
	return c.rpcSynthesisServiceListVoices(ctx, &pb.ListVoicesRequest{Model: model})
}

// VoiceOptions describes reference speech.
type VoiceOptions struct{ Language, Gender, ReferenceText string }

// CreateVoice stores a WAV reference.
func (c *Client) CreateVoice(ctx context.Context, name string, audio []byte, o VoiceOptions) (*pb.CreateVoiceResponse, error) {
	return c.rpcSynthesisServiceCreateVoice(ctx, &pb.CreateVoiceRequest{Name: name, Audio: audio, Language: o.Language, Gender: o.Gender, ReferenceText: o.ReferenceText, FormatHint: "wav"})
}

// DeleteVoice removes the named reference.
func (c *Client) DeleteVoice(ctx context.Context, id string) (*pb.DeleteVoiceResponse, error) {
	return c.rpcSynthesisServiceDeleteVoice(ctx, &pb.DeleteVoiceRequest{Id: id})
}

// CreateRTCSession creates a creator-bound WebRTC session.
func (c *Client) CreateRTCSession(ctx context.Context, browserEvents *bool) (*pb.RtcSessionBootstrap, error) {
	return c.rpcRtcServiceCreateSession(ctx, &pb.RtcCreateSessionRequest{BrowserEvents: browserEvents})
}

func redact(ctx context.Context, message string) string {
	md, _ := metadata.FromOutgoingContext(ctx)
	for _, header := range md.Get("authorization") {
		if token := strings.TrimPrefix(header, "Bearer "); token != "" {
			message = strings.ReplaceAll(message, token, "[redacted]")
		}
	}
	return message
}

func cleanStatus(ctx context.Context, err error) error {
	if err != nil && ctx.Err() != nil {
		return failure(Closed, "stream interrupted")
	}
	if st, ok := status.FromError(err); err != nil && ok {
		return status.Error(st.Code(), redact(ctx, st.Message()))
	}
	return err
}

type safeStream struct {
	grpc.ClientStream
	ctx    context.Context
	closed *atomic.Bool
}

func (s *safeStream) interrupted() bool {
	return s.ctx.Err() != nil || s.closed.Load()
}
func (s *safeStream) result(err error) error {
	if err != nil && s.closed.Load() {
		return failure(Closed, "client closed")
	}
	return cleanStatus(s.ctx, err)
}

func (s *safeStream) RecvMsg(msg any) error {
	if s.interrupted() {
		return failure(Closed, "stream ended")
	}
	if err := s.ClientStream.RecvMsg(msg); err != nil {
		return s.result(err)
	}
	switch m := msg.(type) {
	case *pb.StreamOutput:
		if e := m.GetError(); e != nil {
			e.Message = redact(s.ctx, e.Message)
		}
	case *pb.ConverseServerMessage:
		s.scrub(m)
	case *pb.RtcControlServerMessage:
		s.scrub(m.GetConversation())
		if e := m.GetError(); e != nil {
			e.Message = redact(s.ctx, e.Message)
		}
	}
	return nil
}

func (s *safeStream) SendMsg(msg any) error {
	if s.interrupted() {
		return failure(Closed, "stream ended")
	}
	return s.result(s.ClientStream.SendMsg(msg))
}

func (s *safeStream) CloseSend() error { return s.result(s.ClientStream.CloseSend()) }

func (s *safeStream) scrub(m *pb.ConverseServerMessage) {
	if e := m.GetError(); e != nil {
		e.Message = redact(s.ctx, e.Message)
	}
}
