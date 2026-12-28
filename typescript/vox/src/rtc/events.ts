import type { ConversationEvent } from "../conversation/events.js";

/** A WebRTC session description. */
export interface SessionDescription {
  readonly type: string;
  readonly sdp: string;
}

/** An ICE candidate. */
export interface IceCandidate {
  readonly candidate: string;
  readonly sdpMid?: string;
  readonly sdpMLineIndex?: number;
  readonly usernameFragment?: string;
}

/** Vox's SDP answer to an offer. */
export interface AnswerEvent {
  readonly type: "answer";
  readonly description: SessionDescription;
  readonly generation?: number;
}

/** One of Vox's ICE candidates. */
export interface CandidateEvent {
  readonly type: "candidate";
  readonly candidate: IceCandidate;
  readonly generation?: number;
}

/** Vox has no more ICE candidates for the negotiation. */
export interface CandidatesCompleteEvent {
  readonly type: "candidates_complete";
  readonly generation?: number;
}

/** An application event the browser sent over the data channel; `json` is a JSON document. */
export interface BrowserEvent {
  readonly type: "browser_event";
  readonly name: string;
  readonly json: string;
}

/** A signalling or negotiation error. */
export interface SignalingErrorEvent {
  readonly type: "signaling_error";
  readonly code: string;
  readonly message: string;
  readonly recoverable: boolean;
  readonly generationId?: string;
  readonly generation?: number;
}

/** Vox closed the RTC session. */
export interface RtcClosedEvent {
  readonly type: "closed";
  readonly reason: string;
}

/** A transport-level event such as a connection-state change; `payloadJson` is a JSON document. */
export interface RtcWireEvent {
  readonly type: "wire";
  readonly eventType: string;
  readonly payloadJson: string;
}

/** The events that exist only on the WebRTC call. */
export type RtcOnlyEvent =
  | AnswerEvent
  | CandidateEvent
  | CandidatesCompleteEvent
  | BrowserEvent
  | SignalingErrorEvent
  | RtcClosedEvent
  | RtcWireEvent;

/** Every event of a WebRTC call: the conversation events plus the RTC-only ones. */
export type RtcEvent = ConversationEvent | RtcOnlyEvent;

const RTC_ONLY_TYPES: Readonly<Record<RtcOnlyEvent["type"], true>> = {
  answer: true,
  candidate: true,
  candidates_complete: true,
  browser_event: true,
  signaling_error: true,
  closed: true,
  wire: true,
};

/**
 * Tells conversation events from RTC-only ones.
 *
 * @param event - Any WebRTC call event.
 * @returns True when the event is one of the shared conversation events.
 */
export function isConversationEvent(event: RtcEvent): event is ConversationEvent {
  return !Object.hasOwn(RTC_ONLY_TYPES, event.type);
}
