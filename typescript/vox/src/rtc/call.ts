import { ConversationApi } from "../conversation/api.js";
import type { ConversationCommand } from "../conversation/commands.js";
import { encodeCommand } from "../conversation/encode.js";
import type { ConversationEvent } from "../conversation/events.js";
import type { DuplexCall } from "../duplex.js";
import { isVoxError, protocolError } from "../errors.js";
import {
  EventStream,
  type EventObserver,
  type Observable,
  type Unsubscribe,
} from "../event-stream.js";
import { openWithHandshake } from "../open-stream.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import type { WireRtcClientMessage, WireRtcServerMessage } from "../wire/conversation-messages.js";
import { decodeRtcMessage } from "./decode.js";
import { isConversationEvent, type IceCandidate, type RtcEvent } from "./events.js";

const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;

/** How long `close()` waits for the server to drain before cancelling the call. */
const DRAIN_TIMEOUT_MS = 10_000;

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
export class RtcCall extends ConversationApi {
  /** The RTC session this call controls. */
  readonly sessionId: string;
  readonly #call: ControlCall;
  readonly #stream: EventStream<RtcEvent>;

  /**
   * Wraps an attached call. Use {@link attachRtc} to open one.
   *
   * @param call - The attached duplex call.
   * @param stream - The stream its messages are pushed into.
   * @param sessionId - The session the call is attached to.
   */
  constructor(call: ControlCall, stream: EventStream<RtcEvent>, sessionId: string) {
    super();
    this.#call = call;
    this.#stream = stream;
    this.sessionId = sessionId;
  }

  /**
   * The ordered events of the call. It can be iterated once and ends, or
   * rejects with the failure, when the stream ends. Events buffer until
   * consumed, so the caller must consume them.
   *
   * @returns The event stream.
   */
  events(): AsyncIterable<RtcEvent> {
    return this.#stream;
  }

  /**
   * Observes events without consuming them, alongside {@link events}.
   *
   * @param observer - Receives each event synchronously and the end of the stream.
   * @returns A function that stops the observation.
   */
  observe(observer: EventObserver<RtcEvent>): Unsubscribe {
    return this.#stream.observe(observer);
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
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the event.
   */
  sendClientEvent(name: string, json: string): Promise<void> {
    return this.#call.write({ client_event: { event: name, payload_json: json } });
  }

  /**
   * Asks Vox to close the session, half-closes the stream and waits for Vox to
   * drain and end it. If Vox has not ended it after a bounded wait, the call is
   * cancelled. Closing a call that has already ended resolves quietly.
   *
   * @param reason - Why the call is closing.
   * @returns Resolves when the stream has ended.
   */
  async close(reason: string): Promise<void> {
    try {
      await this.#call.write({ close: { reason } });
    } catch (failure) {
      if (!isVoxError(failure) || failure.kind !== "closed") throw failure;
    }
    await this.#call.drain(DRAIN_TIMEOUT_MS);
  }

  protected send(command: ConversationCommand): Promise<void> {
    return this.#call.write(encodeCommand(command));
  }

  protected conversationEvents(): Observable<ConversationEvent> {
    return {
      observe: (observer) =>
        this.#stream.observe({
          event: (event) => {
            if (isConversationEvent(event)) observer.event(event);
          },
          end: (failure) => observer.end(failure),
        }),
    };
  }
}

function acceptAttached(message: WireRtcServerMessage, sessionId: string): true {
  if (message.msg === "error") {
    const refusal = message.error;
    throw protocolError(
      `Vox refused the attach (${refusal?.code ?? ""}): ${refusal?.message ?? ""}`,
    );
  }
  if (message.msg !== "attached" || message.attached?.session_id !== sessionId) {
    throw protocolError("Vox sent something other than attached for the requested session");
  }
  return true;
}

/**
 * Attaches the creator's control stream to an RTC session: opens `Control`,
 * sends `attach` first and waits for `attached`.
 *
 * @param transport - The Vox channel.
 * @param sessionId - The session created by this caller.
 * @param timeoutMs - How long to wait for `attached`.
 * @returns The call handle.
 * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc` (for example when the caller
 *   did not create the session), `timeout` ("rtc attach"), `closed` or `protocol`.
 */
export async function attachRtc(
  transport: Transport,
  sessionId: string,
  timeoutMs: number = DEFAULT_ATTACH_TIMEOUT_MS,
): Promise<RtcCall> {
  const opened = await openWithHandshake(transport, {
    method: methods.rtcControl,
    first: { attach: { session_id: sessionId } },
    accept: (message) => acceptAttached(message, sessionId),
    decode: decodeRtcMessage,
    wait: { timeoutMs, what: "rtc attach" },
  });
  return new RtcCall(opened.call, opened.events, sessionId);
}
