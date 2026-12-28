# Vox Go SDK 0.1.0

Use Go 1.25.2 or newer. Import github.com/eleven-am/vox-sdks/go/vox.
NewClient takes an HTTP or HTTPS origin and a TokenSource func(context.Context)
(string, error). Return a raw ISIS access token before every RPC. Only open
loopback accepts nil. Use a cancellable context for each stream.

Transcribe accepts recordings up to 64 MiB. StreamTranscription returns a writer
and an event receiver after Ready. SynthesizeAll converts float audio into mono
PCM16. Read Events continuously on either call. The PCM device must cancel echoes
and respect audio suspend, resume and clear. The stream ending ends the call.
Only the creator can attach RTC and cannot reattach after losing control.
ResponseDone indicates the final packet was sent. Mount Gateway behind application
authentication to serve the browser. Consume events through OnEvent in that case.

Run go test -race ./... and go vet ./... locally. To regenerate from the shared
contract use protoc-gen-go 1.36.11 with protoc 31.1 and this command.

    protoc -I../../proto --go_out=paths=source_relative,Mvox.proto=github.com/eleven-am/vox-sdks/go/vox/pb:pb ../../proto/vox.proto

The authorized operator sets VOX_LIVE_CLIENT_ID and VOX_LIVE_CLIENT_SECRET and
runs go run ./examples/live_check. VOX_LIVE_ADMIN=1 also creates and removes
a test voice.
