# Vox Go SDK

Use Go 1.26.0 or newer. Import github.com/eleven-am/vox-sdks/go/vox.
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

Run ./verify locally with golangci-lint v2.16.0 installed. The example uses a fake server. To regenerate from the shared
contract use protoc-gen-go 1.36.11 with protoc 31.1 and this command.

    protoc -I../../proto --go_out=paths=source_relative,Mvox.proto=github.com/eleven-am/vox-sdks/go/vox/pb:pb ../../proto/vox.proto

    go run ./internal/rpcgen

The local generator derives typed unary calls and stream descriptors from
the compiled protobuf descriptor. The official protoc-gen-go-grpc plugin
can replace it later. The drift test checks both the generated output and
the shared source fingerprint.

Set Gateway.OnSession to configure the attached call or refuse it before
gateway.ready. With no hook, the gateway sends the default configuration.
The hook must honor request context cancellation. Its context ends when
setup completes or control ends. A hook blocked elsewhere can retain its
own goroutine. It cannot keep the relay open after control ends, and any
late result is ignored.
Configure serializes updates and waits for SessionCreated or a Rejected error.
Read Events before 4,096 undelivered events accumulate. A further event ends
the call with Closed on Err. Close is idempotent and cancels after five seconds.
SpeakText returns Accepted or Rejected with a generation ID.

The authorized operator sets VOX_LIVE_CLIENT_ID and VOX_LIVE_CLIENT_SECRET and
runs go run ./examples/live_check. VOX_LIVE_ADMIN=1 also creates and removes
a test voice.

Audio and transcription Recv return io.EOF on clean completion. An interruption
or a subsequent read returns Closed. A non-OK server status remains an RPC error.

Give OnSession a deadline. Browser reads start after setup, so a browser
disconnect alone cannot interrupt a pending hook. An upstream end closes
the relay immediately and cancels the hook context.

## Encoded speech

Use `client.SynthesizeFile(ctx, "Hello", vox.MP3, vox.SpeechOptions{})` to collect MP3 bytes.
Choose `vox.Opus` for Ogg Opus. The streaming method `SynthesizeEncoded`
takes the same arguments and yields chunks with data, sample rate and a final flag.
Append bytes in order because chunks may split frames. Only a successful RPC
yields the final chunk. Discard partial output on failure. A server that sends
PCM instead of the requested format returns a Protocol error. The live check
includes an MP3 header check.
