package vox

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/protobuf/proto"
)

type rtcCommands struct{}

func (rtcCommands) update(v *pb.ConversationSessionUpdate) proto.Message {
	return &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_SessionUpdate{SessionUpdate: v}}
}

func (rtcCommands) start(v *pb.ConversationResponseStart) proto.Message {
	return &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_ResponseStart{ResponseStart: v}}
}

func (rtcCommands) delta(v *pb.ConversationResponseDelta) proto.Message {
	return &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_ResponseDelta{ResponseDelta: v}}
}

func (rtcCommands) commit(v *pb.ConversationResponseCommit) proto.Message {
	return &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_ResponseCommit{ResponseCommit: v}}
}

func (rtcCommands) cancelResponse(v *pb.ConversationResponseCancel) proto.Message {
	return &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_ResponseCancel{ResponseCancel: v}}
}

// RTCCall permits only creator attachment and cannot reattach.
// ResponseDone marks transmission, not device playback.
type RTCCall struct{ *receiver[Event] }

// AttachRTC waits ten seconds by default for creator attachment.
func (c *Client) AttachRTC(ctx context.Context, id string) (*RTCCall, error) {
	return c.AttachRTCWithTimeout(ctx, id, attachTimeout)
}

// AttachRTCWithTimeout returns Timeout if the initial attachment takes longer than limit.
func (c *Client) AttachRTCWithTimeout(ctx context.Context, id string, limit time.Duration) (*RTCCall, error) {
	s, err := c.open(ctx, rpcRtcServiceControl)
	if err != nil {
		return nil, err
	}
	a := newReceiver(s, rtcCommands{}, func() (Event, error) {
		m := new(pb.RtcControlServerMessage)
		if err := s.stream.RecvMsg(m); err != nil {
			return nil, err
		}
		return decodeRtcControlServerMessage(m), nil
	})
	first := &pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_Attach{Attach: &pb.RtcControlAttach{SessionId: id}}}
	err = a.begin(first, limit, func(e Event) bool { v, ok := e.(*Attached); return ok && v.SessionId == id })
	if err != nil {
		return nil, err
	}
	return &RTCCall{a}, nil
}

// SendOffer relays SDP and optional ICE restart generation.
func (a *RTCCall) SendOffer(sdp string, restart bool, generation *uint64) error {
	if strings.TrimSpace(sdp) == "" {
		return errors.New("expected a nonempty SDP offer")
	}
	offer := &pb.RtcControlOffer{Offer: &pb.RtcSessionDescription{Type: "offer", Sdp: sdp}, Restart: restart, Generation: generation}
	return a.send(&pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_Offer{Offer: offer}})
}

// SendCandidate relays trickled ICE.
func (a *RTCCall) SendCandidate(candidate *pb.RtcIceCandidate) error {
	return a.send(&pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_Candidate{Candidate: candidate}})
}

// SendCandidatesComplete marks end of ICE candidates.
func (a *RTCCall) SendCandidatesComplete(generation *uint64) error {
	v := &pb.RtcIceCandidatesComplete{Generation: generation}
	return a.send(&pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_CandidatesComplete{CandidatesComplete: v}})
}

// SendClientEvent sends an application payload to the browser.
func (a *RTCCall) SendClientEvent(name string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	v := &pb.RtcClientEvent{Event: name, PayloadJson: string(data)}
	return a.send(&pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_ClientEvent{ClientEvent: v}})
}

// Close requests termination and waits at most five seconds.
func (a *RTCCall) Close(reason string) error {
	return a.closeCall(&pb.RtcControlClientMessage{Msg: &pb.RtcControlClientMessage_Close{Close: &pb.RtcControlClose{Reason: reason}}})
}
