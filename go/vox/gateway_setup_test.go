package vox

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestEndedControlInterruptsBlockedHook(t *testing.T) {
	t.Run("EOF", func(t *testing.T) { checkBlockedHook(t, nil, "control_stream_ended") })
	t.Run("unavailable", func(t *testing.T) {
		checkBlockedHook(t, status.Error(codes.Unavailable, "private"), "control_stream_failed")
	})
}

func checkBlockedHook(t *testing.T, end error, want string) {
	t.Helper()
	returned, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
	endControl := make(chan error, 1)
	relay := Gateway{Client: scenario{endControl: endControl}.client(t), OnSession: func(req *http.Request, _ *RTCCall) error {
		defer close(finished)
		endControl <- end
		<-release
		return SessionRefusal("too late")
	}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { defer close(returned); relay.ServeHTTP(w, r) }))
	defer server.Close()
	defer func() {
		close(release)
		select {
		case <-finished:
		case <-time.After(time.Second):
			t.Error("released hook: expected return")
		}
	}()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	must(t, err)
	defer c.Close()
	deadline := time.Now().Add(2 * time.Second)
	must(t, c.SetReadDeadline(deadline))
	var got envelope
	if err := c.ReadJSON(&got); err != nil || got.Type != "gateway.error" || got.Data.(map[string]any)["message"] != want {
		t.Errorf("control %v during hook: got %v, %v want gateway.error %s", end, got, err, want)
	}
	_, _, err = c.ReadMessage()
	if closed, ok := err.(*websocket.CloseError); !ok || closed.Text != want {
		t.Errorf("control %v: got %v want close %s", end, err, want)
	}
	select {
	case <-returned:
	case <-time.After(time.Until(deadline)):
		t.Errorf("control %v: handler still running, want return before hook release", end)
	}
}
