import { decodeConversationMessage } from "../conversation/decode.js";
import { protocolError } from "../errors.js";
import { parseVoxJson } from "../json.js";
import type { WireIceCandidate, WireRtcServerMessage } from "../wire/conversation-messages.js";
import { longToNumber, optionalField, presentString } from "../wire/fields.js";
import type { IceCandidate, RtcEvent } from "./events.js";

type RtcPayloads = Required<Omit<WireRtcServerMessage, "msg">>;
type RtcKey = Exclude<keyof RtcPayloads, "attached">;

function generation(value: string | undefined): { generation?: number } {
  return optionalField(
    "generation",
    value === undefined ? undefined : longToNumber(value, "generation"),
  );
}

function decodeIceCandidate(candidate: WireIceCandidate): IceCandidate {
  return {
    candidate: candidate.candidate,
    ...optionalField(
      "sdpMid",
      candidate.sdp_mid === undefined ? undefined : presentString(candidate.sdp_mid),
    ),
    ...optionalField("sdpMLineIndex", candidate.sdp_m_line_index),
    ...optionalField(
      "usernameFragment",
      candidate.username_fragment === undefined
        ? undefined
        : presentString(candidate.username_fragment),
    ),
  };
}

type Decoders = { [Key in RtcKey]: (payload: RtcPayloads[Key]) => RtcEvent | undefined };

const DECODERS: Decoders = {
  conversation: decodeConversationMessage,
  answer: (p) => {
    if (p.answer === null) throw protocolError("an RTC answer carries no session description");
    return {
      type: "answer",
      description: { type: p.answer.type, sdp: p.answer.sdp },
      ...generation(p.generation),
    };
  },
  candidate: (p) => ({
    type: "candidate",
    candidate: decodeIceCandidate(p),
    ...generation(p.generation),
  }),
  candidates_complete: (p) => ({ type: "candidates_complete", ...generation(p.generation) }),
  error: (p) => ({
    type: "signaling_error",
    code: p.code,
    message: p.message,
    recoverable: p.recoverable,
    ...optionalField("generationId", presentString(p.generation_id)),
    ...generation(p.generation),
  }),
  closed: (p) => ({ type: "closed", reason: p.reason }),
  browser_event: (p) => {
    parseVoxJson(p.payload_json, "a browser event payload");
    return { type: "browser_event", name: p.event, json: p.payload_json };
  },
  event: (p) => {
    parseVoxJson(p.payload_json, `the payload of ${p.type}`);
    return { type: "wire", eventType: p.type, payloadJson: p.payload_json };
  },
};

/**
 * Decodes one `RtcControlServerMessage`.
 *
 * @param message - The decoded wire message.
 * @returns The typed event, or undefined for `attached` and for a message with no member this
 *   SDK version knows, which are skipped.
 * @throws {VoxError} `protocol` when a known member is malformed.
 */
export function decodeRtcMessage(message: WireRtcServerMessage): RtcEvent | undefined {
  const key = message.msg;
  if (key === undefined || !(key in DECODERS)) return undefined;
  const decode = DECODERS[key as RtcKey] as (payload: unknown) => RtcEvent | undefined;
  return decode(message[key as RtcKey]);
}
