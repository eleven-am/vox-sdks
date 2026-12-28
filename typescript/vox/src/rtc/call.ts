import { ConversationApi } from "../conversation/api.js";
import { errorCodeOf } from "../conversation/decode.js";
import type { ConversationCommand } from "../conversation/commands.js";
import { encodeCommand } from "../conversation/encode.js";
import type { ConversationEvent } from "../conversation/events.js";
import type { DuplexCall } from "../duplex.js";
import type { WaitOptions } from "../await-event.js";
import { protocolError, rejectedError } from "../errors.js";
import type { EventStream, Observable } from "../event-stream.js";
import { openWithHandshake } from "../open-stream.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import type { WireRtcClientMessage, WireRtcServerMessage } from "../wire/conversation-messages.js";
import { decodeRtcMessage } from "./decode.js";
import { isConversationEvent, type IceCandidate, type RtcEvent } from "./events.js";

const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;

type ControlCall = DuplexCall<WireRtcClientMessage, WireRtcServerMessage>;

/** Options for {@link RtcCall.sendOffer}. */
export interface OfferOptions {
  /** True to restart ICE on the existing negotiation. */
  readonly restart?: boolean;
  /** The negotiation generation the offer belongs to. */
  readonly generation?: number;
}

/**
 * A backend's control stream for one Vox-hosted WebRTC call, from
 * `RtcService.Control`.
 *
 * Only the creator of the session may attach. Vox does not let a backend
 * reattach after its control stream drops (a known Vox gap), and the SDK does
 * not fake a reconnect: the call ends with the stream. `response_done` means
 * Vox sent the last packet, not that the device played it.
 */
export class RtcCall extends ConversationApi<RtcEvent> {
  /** The RTC session this call controls. */
  readonly sessionId: string;
  readonly #call: ControlCall;
  #closeReason: string | undefined;

  /**
   * Wraps an attached call. Use {@link attachRtc} to open one.
   *
   * @param call - The attached duplex call.
   * @param events - The stream its messages are pushed into.
   * @param sessionId - The session the call is attached to.
   * @param closeReason - The reason of a `closed` event that arrived before this object existed.
   */
  constructor(
    call: ControlCall,
    events: EventStream<RtcEvent>,
    sessionId: string,
    closeReason?: string,
  ) {
    super(events, call);
    this.#call = call;
    this.sessionId = sessionId;
    this.#closeReason = closeReason;
    events.observe({
      event: (event) => {
        if (event.type === "closed") this.#closeReason ??= event.reason;
      },
      end: () => undefined,
    });
  }

  /** The reason of the first `closed` event Vox sent, recorded as it arrived; undefined before one. */
  get closeReason(): string | undefined {
    return this.#closeReason;
  }

  /**
   * Sends the browser's SDP offer for Vox to answer.
   *
   * @param sdp - The offer SDP.
   * @param options - ICE restart and negotiation generation.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the offer.
   */
  sendOffer(sdp: string, options: OfferOptions = {}): Promise<void> {
    return this.#call.write({
      offer: {
        offer: { type: "offer", sdp },
        restart: options.restart ?? false,
        generation: options.generation,
      },
    });
  }

  /**
   * Sends one remote ICE candidate.
   *
   * @param candidate - The browser's candidate.
   * @param generation - The negotiation generation it belongs to.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the candidate.
   */
  sendCandidate(candidate: IceCandidate, generation?: number): Promise<void> {
    return this.#call.write({
      candidate: {
        candidate: candidate.candidate,
        sdp_mid: candidate.sdpMid,
        sdp_m_line_index: candidate.sdpMLineIndex,
        username_fragment: candidate.usernameFragment,
        generation,
      },
    });
  }

  /**
   * Signals that the browser has no more ICE candidates.
   *
   * @param generation - The negotiation generation it belongs to.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the marker.
   */
  sendCandidatesComplete(generation?: number): Promise<void> {
    return this.#call.write({ candidates_complete: { generation } });
  }

  /**
   * Sends an application event to the browser's data channel.
   *
   * @param name - The event name.
   * @param json - A valid JSON document carrying the payload.
   * @throws {TypeError} When `json` is not valid JSON.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the event.
   */
  async sendClientEvent(name: string, json: string): Promise<void> {
    try {
      JSON.parse(json);
    } catch {
      throw new TypeError("json must be a valid JSON document");
    }
    await this.#call.write({ client_event: { event: name, payload_json: json } });
  }

  /**
   * Asks Vox to close the session, half-closes the stream and waits up to 5
   * seconds for Vox to end it, then cancels the call, the whole within 5
   * seconds. Closing a call that has already ended resolves quietly, and
   * closing twice is safe: the close frame is sent once.
   *
   * @param reason - Why the call is closing.
   * @returns Resolves when the stream has ended.
   */
  close(reason: string): Promise<void> {
    return this.endCall(() => this.#call.write({ close: { reason } }));
  }

  protected async send(command: ConversationCommand): Promise<void> {
    await this.#call.write(encodeCommand(command));
  }

  protected conversationEvents(): Observable<ConversationEvent> {
    return {
      observe: (observer) =>
        this.observe({
          event: (event) => {
            if (isConversationEvent(event)) observer.event(event);
          },
          end: (failure) => observer.end(failure),
        }),
    };
  }
}

function acceptAttached(message: WireRtcServerMessage, sessionId: string): true | undefined {
  if (message.msg === "error" && message.error !== undefined) {
    const { code, message: text, recoverable } = message.error;
    throw rejectedError(errorCodeOf(code), text, recoverable);
  }
  if (message.msg !== "attached") return undefined;
  if (message.attached?.session_id !== sessionId) {
    throw protocolError("Vox attached a session other than the requested one");
  }
  return true;
}

/**
 * Attaches the creator's control stream to an RTC session: opens `Control`,
 * sends `attach` first and waits for `attached`.
 *
 * @param transport - The Vox channel.
 * @param sessionId - The session created by this caller.
 * @param options - `timeoutMs`: how long to wait for `attached` (default 10000).
 * @returns The call handle.
 * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc` (for example when the caller
 *   did not create the session), `timeout` ("rtc attach"), `closed`, `rejected` or `protocol`.
 */
export async function attachRtc(
  transport: Transport,
  sessionId: string,
  options: WaitOptions = {},
): Promise<RtcCall> {
  let closedBeforeCall: string | undefined;
  const opened = await openWithHandshake(transport, {
    method: methods.rtcControl,
    first: { attach: { session_id: sessionId } },
    accept: (message) => acceptAttached(message, sessionId),
    decode: (message) => {
      const event = decodeRtcMessage(message);
      if (event?.type === "closed") closedBeforeCall ??= event.reason;
      return event;
    },
    wait: { timeoutMs: options.timeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS, what: "rtc attach" },
  });
  return new RtcCall(opened.call, opened.events, sessionId, closedBeforeCall);
}
