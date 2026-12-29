// Command live_check exercises Vox with a confidential service identity.
package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	vox "github.com/eleven-am/vox-sdks/go/vox"
	"github.com/google/uuid"
)

const origin = "https://vox.horus.maix.ovh"

func token(ctx context.Context) (string, error) {
	values := url.Values{"grant_type": {"client_credentials"}, "resource": {origin}}
	req, err := http.NewRequestWithContext(ctx, "POST", "https://isis.maix.ovh/oauth2/token", strings.NewReader(values.Encode()))
	if err != nil {
		return "", err
	}
	req.SetBasicAuth(url.QueryEscape(os.Getenv("VOX_LIVE_CLIENT_ID")), url.QueryEscape(os.Getenv("VOX_LIVE_CLIENT_SECRET")))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", errors.New("issuer refused service")
	}
	var body struct {
		Token string `json:"access_token"`
	}
	err = json.NewDecoder(res.Body).Decode(&body)
	return body.Token, err
}

type checks struct {
	client   *vox.Client
	pcm, wav []byte
	rate     int32
}

func wave(data []byte, rate int32) []byte {
	var b bytes.Buffer
	b.WriteString("RIFF")
	put := func(n int32) { _ = binary.Write(&b, binary.LittleEndian, n) }
	put(int32(len(data)) + 36)
	b.WriteString("WAVEfmt ")
	put(16)
	const pcm, mono, blockAlign, bits = 1, 1, 2, 16
	field := func(n uint16) { _ = binary.Write(&b, binary.LittleEndian, n) }
	field(pcm)
	field(mono)
	put(rate)
	put(rate * 2)
	field(blockAlign)
	field(bits)
	b.WriteString("data")
	put(int32(len(data)))
	b.Write(data)
	return b.Bytes()
}

func (c *checks) health(ctx context.Context) error { _, err := c.client.Health(ctx); return err }

func (c *checks) models(ctx context.Context) error { _, err := c.client.ListModels(ctx); return err }

func (c *checks) voices(ctx context.Context) error {
	_, err := c.client.ListVoices(ctx, "")
	return err
}

func isMP3(data []byte) bool {
	const (
		id3      = "ID3"
		syncByte = 0xff
		syncMask = 0xe0
	)
	if bytes.HasPrefix(data, []byte(id3)) {
		return true
	}
	return len(data) >= 2 && data[0] == syncByte && data[1]&syncMask == syncMask
}

func (c *checks) mp3(ctx context.Context) error {
	data, err := c.client.SynthesizeFile(ctx, "Hello.", vox.MP3, vox.SpeechOptions{})
	if err != nil {
		return err
	}
	if isMP3(data) {
		return nil
	}
	return errors.New("missing MP3 header")
}

func (c *checks) synthesize(ctx context.Context) error {
	audio, err := c.client.SynthesizeAll(ctx, "This is a Vox SDK check.", vox.SpeechOptions{})
	if err != nil {
		return err
	}
	data, rate := audio.PCM16, audio.SampleRate
	if len(data) == 0 || rate < 8000 {
		return errors.New("no usable synthesis audio")
	}
	c.pcm = data
	c.rate = rate
	c.wav = wave(data, rate)
	return nil
}

func (c *checks) transcribe(ctx context.Context) error {
	r, err := c.client.Transcribe(ctx, c.wav, vox.TranscribeOptions{FormatHint: "wav"})
	if err != nil {
		return err
	}
	if !strings.Contains(strings.ToLower(r.Text), "check") {
		return errors.New("transcript lacks check")
	}
	return nil
}

func (c *checks) stream(ctx context.Context) error {
	rate := uint32(c.rate)
	in, out, err := c.client.StreamTranscription(ctx, vox.StreamOptions{SampleRate: rate})
	if err != nil {
		return err
	}
	for data := c.pcm; len(data) > 0; {
		n := min(len(data), int(rate)/25)
		if err = in.SendPCM(data[:n], rate); err != nil {
			return err
		}
		data = data[n:]
	}
	if err = in.Finish(); err != nil {
		return err
	}
	for {
		e, err := out.Recv()
		if err != nil {
			return err
		}
		if _, ok := e.(vox.Final); ok {
			return nil
		}
	}
}

func (c *checks) converse(ctx context.Context) error {
	rate := uint32(c.rate)
	a, err := c.client.Converse(ctx, vox.SessionConfig{SampleRate: rate})
	if err != nil {
		return err
	}
	for data := append(c.pcm, make([]byte, rate*3)...); len(data) > 0; {
		n := min(len(data), int(rate)/25)
		if err = a.SendAudio(data[:n], rate); err != nil {
			return err
		}
		data = data[n:]
		time.Sleep(20 * time.Millisecond)
	}
	return awaitSpeech(a)
}

func awaitSpeech(a *vox.Conversation) error {
	var id string
	for e := range a.Events() {
		switch v := e.(type) {
		case *vox.ConversationError:
			return errors.New("conversation error")
		case *vox.TranscriptDone:
			if id != "" {
				continue
			}
			var err error
			id, err = speak(a)
			if err != nil {
				return err
			}
		case *vox.ResponseDone:
			if id != "" && v.GenerationId == id {
				return a.Close()
			}
		}
	}
	if err := a.Err(); err != nil {
		return err
	}
	return io.ErrUnexpectedEOF
}

func (c *checks) rtc(ctx context.Context) error {
	b, err := c.client.CreateRTCSession(ctx, nil)
	if err != nil {
		return err
	}
	call, err := c.client.AttachRTC(ctx, b.SessionId)
	if err != nil {
		return err
	}
	return call.Close("check complete")
}

func (c *checks) admin(ctx context.Context) error {
	ref, err := c.client.CreateVoice(ctx, "sdk-check-"+uuid.NewString(), c.wav, vox.VoiceOptions{})
	if err != nil {
		return err
	}
	d, err := c.client.DeleteVoice(ctx, ref.Voice.Id)
	if err != nil {
		return err
	}
	if !d.Deleted {
		return errors.New("voice cleanup not confirmed")
	}
	return nil
}

func run() int {
	client, err := vox.NewClient(origin, token)
	if err != nil {
		fmt.Println("client FAIL invalid origin")
		return 1
	}
	defer client.Close()
	c := checks{client: client}
	type step struct {
		name string
		fn   func(context.Context) error
	}
	steps := []step{
		{"health", c.health}, {"models", c.models}, {"synthesize", c.synthesize}, {"mp3", c.mp3}, {"transcribe", c.transcribe}, {"stream", c.stream}, {"converse", c.converse}, {"rtc", c.rtc}, {"voices", c.voices}}
	if os.Getenv("VOX_LIVE_ADMIN") == "1" {
		steps = append(steps, step{"admin", c.admin})
	}
	exit := 0
	for _, s := range steps {

		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		err = s.fn(ctx)
		cancel()
		if err != nil {
			fmt.Println(s.name, "FAIL", err)
			exit = 1
		} else {
			fmt.Println(s.name, "PASS")
		}
	}
	return exit
}

func main() { os.Exit(run()) }

func speak(a *vox.Conversation) (string, error) {
	outcome, err := a.SpeakText("Check complete.", vox.ResponseStart{})
	if err != nil {
		return "", err
	}
	accepted, ok := outcome.(vox.Accepted)
	if !ok {
		return "", errors.New("generation refused")
	}
	return accepted.GenerationID, nil
}
