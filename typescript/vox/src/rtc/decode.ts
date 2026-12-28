import { decodeConversationMessage } from "../conversation/decode.js";
import { protocolError } from "../errors.js";
import type { WireIceCandidate, WireRtcServerMessage } from "../wire/conversation-messages.js";
import { longToNumber, presentString } from "../wire/fields.js";
import type { IceCandidate, RtcEvent } from "./events.js";

type RtcPayloads = Required<Omit<WireRtcServerMessage, "msg">>;
type RtcKey = Exclude<keyof RtcPayloads, "attached">;

function generationOf(generation: string | number | undefined): { generation?: number } {
  return generation === undefined ? {} : { generation: longToNumber(generation, "generation") };
}

function optionalString<Name extends string>(
  name: Name,
  value: string | undefined,
): { [Key in Name]?: string } {
  const present = value === undefined ? undefined : presentString(value);
  return present === undefined ? {} : ({ [name]: present } as { [Key in Name]?: string });
}

/**
 * Decodes a wire ICE candidate.
 *
 * @param candidate - The decoded candidate.
 * @returns The public candidate; empty optional fields are omitted.
 */
function decodeIceCandidate(candidate: WireIceCandidate): IceCandidate {
  return {
    candidate: candidate.candidate,
    ...optionalString("sdpMid", candidate.sdp_mid),
    ...(candidate.sdp_m_line_index === undefined
      ? {}
      : { sdpMLineIndex: candidate.sdp_m_line_index }),
    ...optionalString("usernameFragment", candidate.username_fragment),
  };
}

type Decoders = { [Key in RtcKey]: (payload: RtcPayloads[Key]) => RtcEvent };

const DECODERS: Decoders = {
  conversation: decodeConversationMessage,
  answer: (p) => ({
    type: "answer",
    description: { type: p.answer.type, sdp: p.answer.sdp },
    ...generationOf(p.generation),
  }),
  candidate: (p) => ({
    type: "candidate",
    candidate: decodeIceCandidate(p),
    ...generationOf(p.generation),
  }),
  candidates_complete: (p) => ({ type: "candidates_complete", ...generationOf(p.generation) }),
  error: (p) => ({
    type: "signaling_error",
    code: p.code,
    message: p.message,
    recoverable: p.recoverable,
    ...optionalString("generationId", p.generation_id),
    ...generationOf(p.generation),
  }),
  closed: (p) => ({ type: "closed", reason: p.reason }),
  browser_event: (p) => ({ type: "browser_event", name: p.event, json: p.payload_json }),
  event: (p) => ({ type: "wire", eventType: p.type, payloadJson: p.payload_json }),
};

/**
 * Decodes one `RtcControlServerMessage` received after the attach handshake.
 *
 * @param message - The decoded wire message.
 * @returns The typed event.
 * @throws {VoxError} `protocol` for a repeated `attached` or a message with no recognised member.
 */
export function decodeRtcMessage(message: WireRtcServerMessage): RtcEvent {
  const key = message.msg;
  if (key === undefined || !(key in DECODERS)) {
    throw protocolError("Vox sent an unexpected RTC control message");
  }
  const decode = DECODERS[key as RtcKey] as (payload: unknown) => RtcEvent;
  return decode(message[key as RtcKey]);
}
