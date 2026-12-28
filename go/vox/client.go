// Package vox connects trusted backends to the Vox gRPC speech service.
package vox

import (
	"context"
	"crypto/tls"
	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"net"
	"net/url"
	"strings"
)

// TokenSource resolves a raw access token with the current call's cancellation context.
type TokenSource func(context.Context) (string, error)

// Kind identifies a Vox failure.
type Kind string

const (
	// TokenUnavailable retains the caller's original failure via errors.Unwrap.
	TokenUnavailable Kind = "token unavailable"
	// InvalidToken means the provider returned invalid token bytes.
	InvalidToken Kind = "invalid token"
	// RPC indicates a gRPC status failure.
	RPC Kind = "rpc"
	// Closed means no more input can be sent.
	Closed Kind = "closed"
	// Timeout indicates a bounded acknowledgement did not arrive.
	Timeout Kind = "timeout"
	// Protocol signals malformed or unsupported messages.
	Protocol Kind = "protocol"
)

// Error exposes status and safe diagnostic text.
type Error struct {
	Kind    Kind
	Code    codes.Code
	Message string
	cause   error
}

// Error omits private provider details.
func (e *Error) Error() string { return string(e.Kind) + ": " + e.Message }

// Unwrap allows callers to inspect a token provider failure.
func (e *Error) Unwrap() error         { return e.cause }
func failure(k Kind, msg string) error { return &Error{Kind: k, Message: msg} }
func rpcError(err error) error {
	if err == nil {
		return nil
	}
	code := status.Code(err)
	return &Error{Kind: RPC, Code: code, Message: status.Convert(err).Message()}
}

// Client shares one gRPC connection across calls.
type Client struct {
	conn   *grpc.ClientConn
	source TokenSource
}

// NewClient uses system roots for HTTPS. Only open loopback accepts a nil source.
func NewClient(endpoint string, source TokenSource) (*Client, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.TrimSuffix(u.Path, "/") != "" {
		return nil, failure(Protocol, "expected an endpoint origin")
	}
	if source == nil && u.Hostname() != "localhost" && !net.ParseIP(u.Hostname()).IsLoopback() {
		return nil, failure(TokenUnavailable, "missing token source")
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
		return nil, failure(Protocol, "expected http or https")
	}
	conn, err := grpc.NewClient(net.JoinHostPort(u.Hostname(), port), grpc.WithTransportCredentials(creds), grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(65<<20), grpc.MaxCallSendMsgSize(65<<20)))
	if err != nil {
		return nil, rpcError(err)
	}
	return &Client{conn, source}, nil
}

// Close releases all calls and the underlying connection.
func (c *Client) Close() error { return rpcError(c.conn.Close()) }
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
	if err = c.conn.Invoke(ctx, "/vox."+method, req, out); err != nil {
		return nil, rpcError(cleanStatus(ctx, err))
	}
	return out, nil
}
func (c *Client) stream(ctx context.Context, service, method string) (grpc.ClientStream, error) {
	ctx, err := c.authorize(ctx)
	if err != nil {
		return nil, err
	}
	descriptor := pb.File_vox_proto.Services().ByName(protoreflect.Name(service)).Methods().ByName(protoreflect.Name(method))
	desc := &grpc.StreamDesc{StreamName: method, ClientStreams: descriptor.IsStreamingClient(), ServerStreams: descriptor.IsStreamingServer()}
	s, err := c.conn.NewStream(ctx, desc, "/vox."+service+"/"+method)
	if err != nil {
		return nil, rpcError(cleanStatus(ctx, err))
	}
	return &safeStream{s, ctx}, nil
}

// Health reads server readiness.
func (c *Client) Health(ctx context.Context) (*pb.HealthResponse, error) {
	return unary[pb.HealthResponse](c, ctx, "HealthService/Health", &pb.HealthRequest{})
}

// ListModels returns available engines.
func (c *Client) ListModels(ctx context.Context) (*pb.ListModelsResponse, error) {
	return unary[pb.ListModelsResponse](c, ctx, "ModelService/List", &pb.ListModelsRequest{})
}

// ShowModel retrieves a model's configuration and layers.
func (c *Client) ShowModel(ctx context.Context, name string) (*pb.ShowResponse, error) {
	return unary[pb.ShowResponse](c, ctx, "ModelService/Show", &pb.ShowRequest{Name: name})
}

// ListVoices filters by model or lists all voices for an empty model.
func (c *Client) ListVoices(ctx context.Context, model string) (*pb.ListVoicesResponse, error) {
	return unary[pb.ListVoicesResponse](c, ctx, "SynthesisService/ListVoices", &pb.ListVoicesRequest{Model: model})
}

// VoiceOptions describes reference speech.
type VoiceOptions struct{ Language, Gender, ReferenceText string }

// CreateVoice stores a WAV reference.
func (c *Client) CreateVoice(ctx context.Context, name string, audio []byte, o VoiceOptions) (*pb.CreateVoiceResponse, error) {
	return unary[pb.CreateVoiceResponse](c, ctx, "SynthesisService/CreateVoice", &pb.CreateVoiceRequest{Name: name, Audio: audio, Language: o.Language, Gender: o.Gender, ReferenceText: o.ReferenceText, FormatHint: "wav"})
}

// DeleteVoice removes the named reference.
func (c *Client) DeleteVoice(ctx context.Context, id string) (*pb.DeleteVoiceResponse, error) {
	return unary[pb.DeleteVoiceResponse](c, ctx, "SynthesisService/DeleteVoice", &pb.DeleteVoiceRequest{Id: id})
}

// CreateRTCSession creates a creator-bound WebRTC session.
func (c *Client) CreateRTCSession(ctx context.Context, browserEvents *bool) (*pb.RtcSessionBootstrap, error) {
	return unary[pb.RtcSessionBootstrap](c, ctx, "RtcService/CreateSession", &pb.RtcCreateSessionRequest{BrowserEvents: browserEvents})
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
	if st, ok := status.FromError(err); err != nil && ok {
		return status.Error(st.Code(), redact(ctx, st.Message()))
	}
	return err
}

type safeStream struct {
	grpc.ClientStream
	ctx context.Context
}

func (s *safeStream) RecvMsg(msg any) error {
	if err := s.ClientStream.RecvMsg(msg); err != nil {
		return cleanStatus(s.ctx, err)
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
func (s *safeStream) SendMsg(msg any) error { return cleanStatus(s.ctx, s.ClientStream.SendMsg(msg)) }
func (s *safeStream) CloseSend() error      { return cleanStatus(s.ctx, s.ClientStream.CloseSend()) }
func (s *safeStream) scrub(m *pb.ConverseServerMessage) {
	if e := m.GetError(); e != nil {
		e.Message = redact(s.ctx, e.Message)
	}
}
