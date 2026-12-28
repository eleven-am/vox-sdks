package vox

import (
	"context"
	"log"
	"net/http"
	"runtime/debug"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/gorilla/websocket"
)

type browserSession struct {
	ID      string             `json:"sessionId"`
	Expires string             `json:"expiresAt"`
	TTL     uint32             `json:"attachTtlSeconds"`
	ICE     []*pb.RtcIceServer `json:"iceServers"`
}

func bootstrap(b *pb.RtcSessionBootstrap) any {
	return struct {
		Session browserSession `json:"session"`
	}{browserSession{b.SessionId, b.ExpiresAt, b.AttachTtlSeconds, append([]*pb.RtcIceServer{}, b.IceServers...)}}
}

func (g Gateway) configure(req *http.Request, call *RTCCall) error {
	if g.OnSession == nil {
		err := call.Configure(SessionConfig{})
		if failure, ok := err.(*Error); ok && failure.Kind == Closed {
			select {
			case <-call.done:
				return setupEnd(call)
			case <-time.After(closeTimeout):
				return err
			case <-req.Context().Done():
				return err
			}
		}
		if end := setupResult(call, nil); end != nil {
			return end
		}
		return err
	}
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	result := make(chan error, 1)
	go g.runHook(req.Clone(ctx), call, result)
	select {
	case err := <-result:
		return err
	case <-call.done:
		select {
		case err := <-result:
			return err
		default:
			return setupEnd(call)
		}
	}
}

func (g Gateway) runHook(req *http.Request, call *RTCCall, result chan<- error) {
	var outcome error = SessionRefusal("session refused")
	defer func() {
		if recovered := recover(); recovered != nil {
			log.Printf("vox: Gateway.OnSession panicked: %v\n%s", recovered, debug.Stack())
			outcome = SessionRefusal("session refused")
		}
		result <- outcome
	}()
	outcome = setupResult(call, nil)
	if outcome == nil {
		outcome = g.OnSession(req, call)
	}
}

func setupResult(call *RTCCall, err error) error {
	if err != nil {
		return err
	}
	if closed := call.receivedClose.Load(); closed != nil {
		return closeReason(closed)
	}
	select {
	case <-call.done:
		return setupEnd(call)
	default:
		return nil
	}
}

func closeReason(closed *string) error {
	if *closed != "" {
		return SessionRefusal(*closed)
	}
	return SessionRefusal("control_stream_ended")
}

func setupEnd(call *RTCCall) error {
	if closed := call.receivedClose.Load(); closed != nil {
		return closeReason(closed)
	}
	if call.terminal != nil {
		return SessionRefusal("control_stream_failed")
	}
	return SessionRefusal("control_stream_ended")
}

func closeBrowser(socket *websocket.Conn, reason string) {
	_ = socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, reason), time.Now().Add(socketWriteTimeout))
	_ = socket.Close()
}

// ServeHTTP owns a single creator attachment for the WebSocket lifetime.
func (g Gateway) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	var upgrader websocket.Upgrader
	socket, err := upgrader.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	reason := ""
	defer func() { closeBrowser(socket, reason) }()
	socket.SetReadLimit(maxSignalBytes)
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	r := relay{socket: socket, pending: make(map[uint64]string)}
	enabled := true
	b, err := g.Client.CreateRTCSession(ctx, &enabled)
	if err == nil {
		r.sessionID = b.SessionId
		r.call, err = g.Client.AttachRTC(ctx, b.SessionId)
	}
	if err != nil {
		_ = r.send("", "gateway.error", map[string]string{"message": "Vox session failed"})
		return
	}
	defer func() { _ = r.call.Close(reason) }()
	reason = browserDisconnected
	if err = setupResult(r.call, g.configure(req, r.call)); err != nil {
		reason = refusalReason(err)
		_ = r.send("", "gateway.error", map[string]string{"message": reason})
		return
	}
	if r.send("", "gateway.ready", bootstrap(b)) != nil {
		return
	}
	commands := make(chan command)
	go readCommands(ctx, socket, commands)
	reason = r.run(ctx, commands, g.OnEvent)
}

// SessionRefusal is an explicitly browser-safe refusal reason from OnSession.
type SessionRefusal string

// Error returns the public reason supplied by the application.
func (r SessionRefusal) Error() string { return string(r) }

func refusalReason(err error) string {
	const maxCloseReasonBytes = 123
	if denied, ok := err.(SessionRefusal); ok && len(denied) <= maxCloseReasonBytes {
		return string(denied)
	}
	return "session refused"
}
