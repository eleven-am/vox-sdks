package vox

import (
	"io"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Kind identifies a Vox failure.
type Kind string

const (
	// TokenUnavailable retains the caller's original failure via errors.Unwrap.
	TokenUnavailable Kind = "token unavailable"
	// InvalidToken means the provider returned invalid token bytes.
	InvalidToken Kind = "invalid token"
	// RPC indicates a gRPC status failure.
	RPC Kind = "rpc"
	// Closed means the stream ended or the event consumer stalled.
	Closed Kind = "closed"
	// Timeout indicates a bounded acknowledgement did not arrive.
	Timeout Kind = "timeout"
	// Protocol signals malformed or unsupported messages.
	Protocol Kind = "protocol"
)

// Error exposes Code for RPC, GenerationID for response timeouts and a private cause for TokenUnavailable.
type Error struct {
	GenerationID string
	Kind         Kind
	Code         codes.Code
	Message      string
	cause        error
}

// Error omits private provider details.
func (e *Error) Error() string { return string(e.Kind) + ": " + e.Message }

// Unwrap allows callers to inspect a token provider failure.
func (e *Error) Unwrap() error { return e.cause }

func failure(k Kind, msg string) error { return &Error{Kind: k, Message: msg} }

func rpcError(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := err.(*Error); ok {
		return err
	}
	if err == io.EOF {
		return failure(Closed, "stream ended")
	}
	code := status.Code(err)
	return &Error{Kind: RPC, Code: code, Message: status.Convert(err).Message()}
}

func receiveError(err error) error {
	if err == io.EOF {
		return io.EOF
	}
	return rpcError(err)
}
