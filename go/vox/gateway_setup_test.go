package vox

import (
	"bytes"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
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

func TestExpiredOnAttach(t *testing.T) {
	srv := httptest.NewServer(Gateway{Client: scenario{expireOnAttach: true}.client(t)})
	defer srv.Close()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	must(t, err)
	defer c.Close()
	must(t, c.SetReadDeadline(time.Now().Add(time.Second)))
	var got envelope
	must(t, c.ReadJSON(&got))
	if got.Type != "gateway.error" || got.Data.(map[string]any)["message"] != "expired" {
		t.Fatalf("attach then immediate expiry: got %v want gateway.error expired", got)
	}
}

func TestNoHookAfterExpiry(t *testing.T) {
	c := scenario{expireOnAttach: true}.client(t)
	call, err := c.AttachRTC(t.Context(), "owner")
	must(t, err)
	<-call.done
	invoked := make(chan struct{})
	g := Gateway{OnSession: func(*http.Request, *RTCCall) error { close(invoked); return nil }}
	result := make(chan error, 1)
	g.runHook(httptest.NewRequest(http.MethodGet, "/", nil), call, result)
	select {
	case <-invoked:
		t.Error("expired before hook dispatch: hook invoked, want skipped")
	default:
	}
	if got := <-result; got != SessionRefusal("expired") {
		t.Errorf("expired before hook dispatch: got %v want expired", got)
	}
}

func TestClosedBeforePumpCleanup(t *testing.T) {
	received, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	s := &sender{cancel: func() { close(received); <-release }}
	a := newReceiver(s, rtcCommands{}, func() (Event, error) { return &RTCClosed{&pb.RtcControlClosed{Reason: "expired"}}, nil })
	go a.pump()
	<-received
	if got := setupResult(&RTCCall{a}, nil); got != SessionRefusal("expired") {
		t.Errorf("Closed received before cleanup: got %v want expired", got)
	}
}

func TestHookPanicDiagnostics(t *testing.T) {
	var output bytes.Buffer
	original := log.Writer()
	log.SetOutput(&output)
	defer log.SetOutput(original)
	req := httptest.NewRequest(http.MethodGet, "/private-path", nil)
	hook := Gateway{OnSession: func(*http.Request, *RTCCall) error { panic("fixture panic") }}
	call := &RTCCall{&receiver[Event]{Call: &Call{done: make(chan struct{})}}}
	result := make(chan error, 1)
	hook.runHook(req, call, result)
	if got := <-result; got != SessionRefusal("session refused") {
		t.Fatalf("panic: got %v want generic refusal", got)
	}
	got := output.String()
	if !strings.Contains(got, "fixture panic") || !strings.Contains(got, "TestHookPanicDiagnostics") || strings.Contains(got, "private-path") {
		t.Fatalf("panic: got %q want value and stack without request", got)
	}
}
