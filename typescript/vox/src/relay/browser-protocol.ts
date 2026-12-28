import type { JsonObject } from "../json.js";
import type { IceCandidate } from "../rtc/events.js";
import { optionalField } from "../wire/fields.js";

/** The WebSocket close codes the relay sends. */
export const CloseCode = {
  normal: 1000,
  goingAway: 1001,
  internalError: 1011,
} as const;

/** Optional details of a {@link RelayCommandError}. */
export interface RelayCommandErrorOptions {
  /** A stable code sent in `gateway.error`, such as `command_invalid`. */
  readonly code?: string;
  /** The ID of the browser request that caused the error. */
  readonly requestId?: string;
}

/** A browser message that violates the gateway protocol. */
export class RelayCommandError extends Error {
  /** The machine-readable code sent in `gateway.error`, when there is one. */
  readonly code: string | undefined;
  /** The ID of the offending browser request, when the frame was well-formed enough to have one. */
  readonly requestId: string | undefined;

  /**
   * Builds the error.
   *
   * @param message - The text sent back in `gateway.error`.
   * @param options - The code and request ID.
   */
  constructor(message: string, options: RelayCommandErrorOptions = {}) {
    super(message);
    this.name = "RelayCommandError";
    this.code = options.code;
    this.requestId = options.requestId;
  }
}

/** An SDP offer from the browser. */
export interface OfferMessage {
  readonly kind: "offer";
  readonly id: string;
  readonly sdp: string;
  readonly restart: boolean;
  readonly generation?: number;
}

/** An ICE candidate from the browser, or null for end of candidates. */
export interface CandidateMessage {
  readonly kind: "candidate";
  readonly id: string;
  readonly candidate: IceCandidate | null;
  readonly generation?: number;
}

/** The browser asks to end the call. */
export interface CloseMessage {
  readonly kind: "close";
  readonly id: string;
  readonly reason: string;
}

/** A message from the browser to the gateway. */
export type BrowserMessage = OfferMessage | CandidateMessage | CloseMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envelope(text: string): { id: string; type: string; payload: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RelayCommandError("RTC gateway message must be valid JSON");
  }
  if (!isRecord(parsed)) throw new RelayCommandError("RTC gateway message must be an object");
  const id = typeof parsed["id"] === "string" ? parsed["id"].trim() : "";
  const type = typeof parsed["type"] === "string" ? parsed["type"].trim() : "";
  const payload = parsed["data"];
  if (!id || !type || !isRecord(payload)) {
    throw new RelayCommandError("RTC gateway message requires id, type, and object data");
  }
  return { id, type, payload };
}

function parseGeneration(payload: Record<string, unknown>, command: string): number | undefined {
  if (!Object.hasOwn(payload, "generation")) return undefined;
  const value = payload["generation"];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RelayCommandError(`${command} generation must be a positive safe integer`, {
      code: "command_invalid",
    });
  }
  return value;
}

function offerSdp(value: unknown): string {
  if (!isRecord(value) || value["type"] !== "offer" || typeof value["sdp"] !== "string") {
    throw new RelayCommandError("rtc.offer requires a non-empty SDP offer");
  }
  if (!value["sdp"].trim()) throw new RelayCommandError("rtc.offer requires a non-empty SDP offer");
  return value["sdp"];
}

function candidateOf(value: unknown): IceCandidate | null {
  if (value === null) return null;
  if (!isRecord(value) || typeof value["candidate"] !== "string") {
    throw new RelayCommandError("rtc.ice_candidate requires a candidate object or null");
  }
  const { sdpMid, sdpMLineIndex, usernameFragment } = value;
  return {
    candidate: value["candidate"],
    ...(typeof sdpMid === "string" ? { sdpMid } : {}),
    ...(typeof sdpMLineIndex === "number" ? { sdpMLineIndex } : {}),
    ...(typeof usernameFragment === "string" ? { usernameFragment } : {}),
  };
}

/**
 * Parses one text frame from the browser client.
 *
 * @param text - The WebSocket frame.
 * @returns The typed message.
 * @throws {RelayCommandError} When the frame is not valid JSON, lacks `id`, `type` or `data`,
 *   has an unsupported type, or carries a malformed offer, candidate or generation.
 */
export function parseBrowserMessage(text: string): BrowserMessage {
  const { id, type, payload } = envelope(text);
  try {
    return typedMessage(id, type, payload);
  } catch (failure) {
    if (!(failure instanceof RelayCommandError)) throw failure;
    throw new RelayCommandError(failure.message, { code: failure.code, requestId: id });
  }
}

function typedMessage(id: string, type: string, payload: Record<string, unknown>): BrowserMessage {
  switch (type) {
    case "rtc.offer":
      return {
        kind: "offer",
        id,
        sdp: offerSdp(payload["offer"]),
        restart: payload["restart"] === true,
        ...optionalField("generation", parseGeneration(payload, type)),
      };
    case "rtc.ice_candidate":
      return {
        kind: "candidate",
        id,
        candidate: candidateOf(payload["candidate"]),
        ...optionalField("generation", parseGeneration(payload, type)),
      };
    case "rtc.close":
      return {
        kind: "close",
        id,
        reason: typeof payload["reason"] === "string" ? payload["reason"] : "client_closed",
      };
    default:
      throw new RelayCommandError(`Unsupported RTC gateway message type: ${type}`);
  }
}

/**
 * Encodes one gateway-to-browser frame.
 *
 * @param type - The event type.
 * @param payload - The event payload.
 * @param id - The ID of the browser request this answers, if any.
 * @returns The JSON text to send.
 */
export function encodeFrame(type: string, payload: JsonObject, id?: string): string {
  // eslint-disable-next-line id-denylist -- key of the browser gateway frame
  return JSON.stringify({ ...(id ? { id } : {}), type, data: payload });
}
