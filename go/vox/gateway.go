package vox

import (
	"context"
	"encoding/json"
	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"github.com/gorilla/websocket"
	"net/http"
	"time"
)

// Gateway relays browser signaling behind the application's HTTP authentication.
// OnEvent must return promptly and must not consume the call's Events stream.
type Gateway struct {
	Client  *Client
	OnEvent func(*RTCCall, Event)
}
type envelope struct {
	ID   string `json:"id,omitempty"`
	Type string `json:"type"`
	Data any    `json:"data"`
}
type command struct {
	ID   string `json:"id"`
	Type string `json:"type"`
	Data struct {
		Generation *uint64                    `json:"generation"`
		Offer      struct{ Type, SDP string } `json:"offer"`
		Restart    bool                       `json:"restart"`
		Candidate  json.RawMessage            `json:"candidate"`
		Reason     string                     `json:"reason"`
	} `json:"data"`
}
type relay struct {
	socket    *websocket.Conn
	call      *RTCCall
	pending   map[uint64]string
	generated bool
}

func (r *relay) send(id, kind string, data any) error {
	if err := r.socket.SetWriteDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return err
	}
	return r.socket.WriteJSON(envelope{id, kind, data})
}
func bootstrap(b *pb.RtcSessionBootstrap) any {
	servers := make([]any, 0, len(b.IceServers))
	for _, ice := range b.IceServers {
		servers = append(servers, ice)
	}
	return map[string]any{"session": map[string]any{"sessionId": b.SessionId, "expiresAt": b.ExpiresAt, "attachTtlSeconds": b.AttachTtlSeconds, "iceServers": servers}}
}

// ServeHTTP owns a single creator attachment for the WebSocket lifetime.
func (g Gateway) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	var upgrader websocket.Upgrader
	socket, err := upgrader.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer socket.Close()
	socket.SetReadLimit(256 << 10)
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	r := relay{socket: socket, pending: make(map[uint64]string)}
	enabled := true
	b, err := g.Client.CreateRTCSession(ctx, &enabled)
	if err == nil {
		r.call, err = g.Client.AttachRTC(ctx, b.SessionId)
	}
	if err != nil {
		_ = r.send("", "gateway.error", map[string]string{"message": "Vox session failed"})
		return
	}
	if r.send("", "gateway.ready", bootstrap(b)) != nil {
		return
	}
	commands := make(chan command)
	go readCommands(ctx, socket, commands)
	r.run(ctx, commands, g.OnEvent)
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
			m.Type = ""
		}
		select {
		case ch <- m:
		case <-ctx.Done():
			return
		}
	}
}
func (r *relay) run(ctx context.Context, commands <-chan command, hook func(*RTCCall, Event)) {
	for {
		select {
		case <-ctx.Done():
			return
		case m, ok := <-commands:
			if !r.dispatch(m, ok) {
				return
			}
		case e, ok := <-r.call.Events():
			if !ok || e.Err != nil || r.forward(e) != nil {
				return
			}
			if hook != nil {
				hook(r.call, e)
			}
		}
	}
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
	if (n == 0 && (r.generated || d.Generation != nil)) || n > 1<<53-1 {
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
	id := r.pending[key]
	delete(r.pending, key)
	if g != nil {
		data["generation"] = key
	}
	return r.send(id, kind, data)
}
func (r *relay) forward(e Event) error {
	switch {
	case e.Answer != nil:
		return r.answer("rtc.answer", e.Answer.Generation, map[string]any{"answer": e.Answer.Answer})
	case e.SignalingError != nil:
		v := e.SignalingError
		return r.answer("rtc.signaling_error", v.Generation, map[string]any{"message": v.Message, "code": v.Code, "recoverable": v.Recoverable})
	case e.Candidate != nil:
		v := e.Candidate
		return r.send("", "rtc.ice_candidate", map[string]any{"generation": v.Generation, "candidate": map[string]any{"candidate": v.Candidate, "sdpMid": v.SdpMid, "sdpMLineIndex": v.SdpMLineIndex, "usernameFragment": v.UsernameFragment}})
	case e.CandidatesComplete != nil:
		return r.send("", "rtc.ice_candidate", map[string]any{"generation": e.CandidatesComplete.Generation, "candidate": nil})
	case e.Closed != nil:
		return r.send("", "rtc.session.closed", e.Closed)
	case e.Error != nil:
		return r.send("", "error", map[string]any{"code": e.Error.Code, "message": e.Error.Message, "recoverable": e.Error.Recoverable, "generation_id": e.Error.GenerationID})
	case e.BrowserEvent != nil:
		return r.send("", "browser.event", map[string]any{"event": e.BrowserEvent.Name, "payload": e.BrowserEvent.JSON})
	case e.Wire != nil:
		return r.send("", e.Wire.Type, json.RawMessage(e.Wire.PayloadJson))
	}
	return nil
}

func (r *relay) dispatch(m command, ok bool) bool {
	if !ok {
		_ = r.call.Close("browser_disconnected")
		return false
	}
	if m.Type == "rtc.close" {
		_ = r.call.Close(m.Data.Reason)
		return false
	}
	if err := r.command(m); err != nil {
		return r.send(m.ID, "gateway.error", map[string]string{"message": "Invalid RTC command", "code": "command_invalid"}) == nil
	}
	return true
}
