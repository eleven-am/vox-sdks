package vox

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/gorilla/websocket"
)

const (
	socketWriteTimeout  = 10 * time.Second
	maxSignalBytes      = 256 << 10
	maxSafeGeneration   = 1<<53 - 1
	browserDisconnected = "browser_disconnected"
)

// Gateway relays browser signaling behind the application's HTTP authentication.
// OnEvent must return promptly and must not consume the call's Events stream.
type Gateway struct {
	Client *Client
	// OnSession configures or refuses a caller before ready. Nil selects defaults.
	// Honor the request context, which ends with setup. A blocked hook that
	// ignores cancellation can retain its goroutine after the relay exits.
	OnSession func(*http.Request, *RTCCall) error
	OnEvent   func(*RTCCall, Event)
}
type envelope struct {
	ID   string `json:"id,omitempty"`
	Type string `json:"type"`
	Data any    `json:"data"`
}
type command struct {
	parseErr error
	ID       string `json:"id"`
	Type     string `json:"type"`
	Data     struct {
		Generation *uint64                    `json:"generation"`
		Offer      struct{ Type, SDP string } `json:"offer"`
		Restart    bool                       `json:"restart"`
		Candidate  json.RawMessage            `json:"candidate"`
		Reason     string                     `json:"reason"`
	} `json:"data"`
}
type relay struct {
	sessionID string
	socket    *websocket.Conn
	call      *RTCCall
	pending   map[uint64]string
	generated bool
}

func (r *relay) send(id, kind string, data any) error {
	if err := r.socket.SetWriteDeadline(time.Now().Add(socketWriteTimeout)); err != nil {
		return err
	}
	if r.sessionID != "" && kind != "gateway.ready" && kind != "gateway.error" {
		fields, err := scopedPayload(data, r.sessionID)
		if err != nil {
			return err
		}
		data = fields
	}
	return r.socket.WriteJSON(envelope{id, kind, data})
}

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
		return setupResult(call, call.Configure(SessionConfig{}))
	}
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	result := make(chan error, 1)
	go g.runHook(req.Clone(ctx), call, result)
	select {
	case err := <-result:
		return setupResult(call, err)
	case <-call.done:
		select {
		case err := <-result:
			return setupResult(call, err)
		default:
			return setupEnd(call)
		}
	}
}

func (g Gateway) runHook(req *http.Request, call *RTCCall, result chan<- error) {
	var outcome error = SessionRefusal("session refused")
	defer func() {
		if recover() != nil {
			outcome = SessionRefusal("session refused")
		}
		result <- outcome
	}()
	outcome = g.OnSession(req, call)
}

func setupResult(call *RTCCall, err error) error {
	if err != nil {
		return err
	}
	select {
	case <-call.done:
		return setupEnd(call)
	default:
		return nil
	}
}

func setupEnd(call *RTCCall) error {
	if call.endReason != "" {
		return SessionRefusal(call.endReason)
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
	if err = g.configure(req, r.call); err != nil {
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

func readCommands(ctx context.Context, s *websocket.Conn, ch chan<- command) {
	defer close(ch)
	for {
		kind, data, err := s.ReadMessage()
		if err != nil {
			return
		}
		var m command
		if kind != websocket.TextMessage || json.Unmarshal(data, &m) != nil {
			m.parseErr = failure(Protocol, "invalid browser frame")
		}
		select {
		case ch <- m:
		case <-ctx.Done():
			return
		}
	}
}

func (r *relay) run(ctx context.Context, commands <-chan command, hook func(*RTCCall, Event)) string {
	for {
		select {
		case <-ctx.Done():
			return browserDisconnected
		case m, ok := <-commands:
			if !ok || !r.dispatch(m) {
				return browserDisconnected
			}
		case e, ok := <-r.call.Events():
			if !ok || r.deliver(e, hook) != nil {
				return browserDisconnected
			}
			if closed, ok := e.(*RTCClosed); ok {
				return closed.Reason
			}
		}
	}
}

func (r *relay) deliver(e Event, hook func(*RTCCall, Event)) error {
	if err := r.forward(e); err != nil {
		return err
	}
	if hook != nil {
		hook(r.call, e)
	}
	return nil
}

func generation(g *uint64) uint64 {
	if g == nil {
		return 0
	}
	return *g
}

func (r *relay) command(m command) error {
	d := m.Data
	n := generation(d.Generation)
	bad := failure(Protocol, "invalid signaling")
	if (n == 0 && (r.generated || d.Generation != nil)) || n > maxSafeGeneration {
		return bad
	}
	switch m.Type {
	case "rtc.offer":
		if _, exists := r.pending[n]; exists || d.Offer.Type != "offer" || d.Offer.SDP == "" {
			return bad
		}
		if err := r.call.SendOffer(d.Offer.SDP, d.Restart, d.Generation); err != nil {
			return err
		}
		r.generated = d.Generation != nil
		r.pending[n] = m.ID
		return nil
	case "rtc.ice_candidate":
		if string(d.Candidate) == "null" {
			return r.call.SendCandidatesComplete(d.Generation)
		}
		var ice struct {
			Candidate        *string
			SDPMid           *string
			SDPMLineIndex    *uint32
			UsernameFragment *string
		}
		if json.Unmarshal(d.Candidate, &ice) != nil || ice.Candidate == nil {
			return bad
		}
		return r.call.SendCandidate(&pb.RtcIceCandidate{Candidate: *ice.Candidate, SdpMid: ice.SDPMid, SdpMLineIndex: ice.SDPMLineIndex, UsernameFragment: ice.UsernameFragment, Generation: d.Generation})
	}
	return bad
}

func (r *relay) answer(kind string, g *uint64, data map[string]any) error {
	key := generation(g)
	if g == nil && len(r.pending) == 1 {
		for n := range r.pending {
			key = n
		}
	}
	id := r.pending[key]
	delete(r.pending, key)
	if g != nil {
		data["generation"] = key
	}
	return r.send(id, kind, data)
}

func (r *relay) forward(e Event) error {
	switch v := e.(type) {
	case *Answer:
		return r.answer("rtc.answer", v.Generation, map[string]any{"answer": v.Answer})
	case *SignalingError:
		return r.answer("rtc.signaling_error", v.Generation, map[string]any{"message": v.Message, "code": v.Code, "recoverable": v.Recoverable})
	case *Candidate:
		return r.send("", "rtc.ice_candidate", map[string]any{"generation": v.Generation, "candidate": map[string]any{"candidate": v.Candidate, "sdpMid": v.SdpMid, "sdpMLineIndex": v.SdpMLineIndex, "usernameFragment": v.UsernameFragment}})
	case *CandidatesComplete:
		return r.send("", "rtc.ice_candidate", map[string]any{"generation": v.Generation, "candidate": nil})
	case *RTCClosed:
		return r.send("", "rtc.session.closed", v.RtcControlClosed)
	case *BrowserEvent:
		return r.send("", "browser.event", map[string]any{"event": v.Name, "payload": v.JSON})
	case *WireEvent:
		if v.Type != "response.audio.delta" {
			return r.send("", v.Type, json.RawMessage(v.PayloadJson))
		}
	case ConversationEvent:
		return r.conversation(v)
	}
	return nil
}

func (r *relay) dispatch(m command) bool {
	if m.parseErr != nil {
		return r.invalid(m.ID)
	}
	if m.Type == "rtc.close" {
		return r.call.Close(m.Data.Reason) == nil
	}
	if err := r.command(m); err != nil {
		return r.invalid(m.ID)
	}
	return true
}

func (r *relay) invalid(id string) bool {
	return r.send(id, "gateway.error", map[string]string{"message": "Invalid RTC command", "code": "command_invalid"}) == nil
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
