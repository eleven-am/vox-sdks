import type { IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";
import type { JsonObject } from "../json.js";
import type { RecognitionOptions } from "../conversation/api.js";
import type { RtcBootstrap } from "../rtc/bootstrap.js";
import type { RtcCall } from "../rtc/call.js";
import type { RtcEvent } from "../rtc/events.js";
import { optionalField } from "../wire/fields.js";
import {
  CloseCode,
  encodeFrame,
  parseBrowserMessage,
  RelayCommandError,
  type BrowserMessage,
  type CandidateMessage,
  type OfferMessage,
} from "./browser-protocol.js";
import { toBrowserFrame } from "./server-events.js";

/** What a relay hook is told about a browser session that has ended. */
export interface RelayClosedContext {
  /** The HTTP upgrade request the browser connected with. */
  readonly request: IncomingMessage;
  /** The control stream, already closed. */
  readonly call: RtcCall;
  /** Why the session ended. */
  readonly reason: string;
}

/** The hooks a session reports to; supplied by the relay. */
export interface RelaySessionHooks {
  readonly onSession?:
    ((request: IncomingMessage, call: RtcCall) => void | Promise<void>) | undefined;
  readonly onSessionClosed?: ((context: RelayClosedContext) => void | Promise<void>) | undefined;
  readonly report: (error: unknown) => void;
  readonly released: (session: RelaySession) => void;
}

/** The browser side of one session. */
export interface BrowserConnection {
  readonly socket: WebSocket;
  readonly request: IncomingMessage;
}

const MAX_CLOSE_REASON_BYTES = 120;
const GENERATED_OFFER_REQUIRES_GENERATION =
  "rtc.ice_candidate requires generation for a generated RTC negotiation";
const SETUP_BUFFER_LIMIT = 256;
const SETUP_BUFFER_OVERFLOW_REASON = "session_setup_buffer_overflow";

/** An event of the call with the recognition options of the configuration it answers. */
interface StampedEvent {
  readonly event: RtcEvent;
  readonly recognition: RecognitionOptions;
}

interface HeldTraffic {
  readonly events: StampedEvent[];
  readonly messages: RawData[];
}

interface CloseRequest {
  readonly reason: string;
  readonly socketCode: number;
}

interface StartingPhase {
  readonly kind: "starting";
  readonly held: HeldTraffic;
  requested?: CloseRequest;
}

/**
 * The session's life: `starting` while the hook runs (traffic is held and a
 * close is only noted), `ready` once the hook accepted, `ending` from the
 * moment teardown begins. Nothing is forwarded or dispatched in any phase but
 * `ready`.
 */
type Phase = StartingPhase | { readonly kind: "ready" } | { readonly kind: "ending" };

function closeReason(reason: string): string {
  const encoded = Buffer.from(reason, "utf8");
  return encoded.length <= MAX_CLOSE_REASON_BYTES
    ? reason
    : encoded.subarray(0, MAX_CLOSE_REASON_BYTES).toString("utf8").replace(/�$/, "");
}

function rawText(raw: RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return raw instanceof ArrayBuffer ? Buffer.from(raw).toString("utf8") : raw.toString("utf8");
}

function describeFailure(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/**
 * One browser's session: creates nothing itself, but relays between the
 * browser's WebSocket (the unchanged `@eleven-am/vox-rtc-client` protocol) and
 * the attached Vox control stream. It consumes the call's `events()`, so the
 * application observes the call with `call.observe` instead.
 */
export class RelaySession {
  readonly #connection: BrowserConnection;
  readonly #call: RtcCall;
  readonly #bootstrap: RtcBootstrap;
  readonly #hooks: RelaySessionHooks;
  #phase: Phase = { kind: "ending" };
  #pendingOfferId: string | undefined;
  #generatedOffer = false;
  #refused = false;
  #closing: Promise<void> | undefined;
  readonly #closed: Promise<void>;
  #markClosed: () => void = () => undefined;

  /**
   * Builds a session around an attached call.
   *
   * @param connection - The browser's WebSocket and upgrade request.
   * @param call - The attached control stream.
   * @param bootstrap - The session details sent to the browser in `gateway.ready`.
   * @param hooks - The relay's hooks.
   */
  constructor(
    connection: BrowserConnection,
    call: RtcCall,
    bootstrap: RtcBootstrap,
    hooks: RelaySessionHooks,
  ) {
    this.#connection = connection;
    this.#call = call;
    this.#bootstrap = bootstrap;
    this.#hooks = hooks;
    this.#closed = new Promise((resolve) => {
      this.#markClosed = resolve;
    });
  }

  /**
   * Starts relaying, runs the session hook (or sends Vox's default
   * `session_update` when there is none) and tells the browser it is ready.
   * Until the hook accepts, events from Vox and messages from the browser are
   * held; a refusal drops them, and the refusal reason wins over any close
   * requested meanwhile. If the call ends while the hook is still running, the
   * session ends at once, without waiting for the hook, unless the hook already
   * refused. The reason is the one in a typed `closed` event from Vox when there
   * was one; only otherwise is it the generic `control_stream_ended` or
   * `control_stream_failed`.
   *
   * @returns Resolves when the session is ready or has been closed.
   */
  async start(): Promise<void> {
    const setup = Promise.resolve().then(() => this.#runHook());
    const held: HeldTraffic = { events: [], messages: [] };
    const starting: StartingPhase = { kind: "starting", held };
    this.#phase = starting;
    this.#call.observe({
      event: () => undefined,
      end: (failure) => {
        if (this.#phase.kind !== "starting" || this.#refused) return;
        const endReason = failure ? "control_stream_failed" : "control_stream_ended";
        void this.#terminate(this.#call.closeReason ?? endReason, CloseCode.normal);
      },
    });
    void this.#pump();
    this.#connection.socket.on("message", (raw) => void this.#onMessage(raw));
    const settled = await Promise.race([setup, this.#closed]);
    if (this.#phase !== starting) {
      await this.#closed;
      return;
    }
    const failure = settled;
    if (failure !== undefined) {
      const refusal = describeFailure(failure);
      this.#send("gateway.error", { message: refusal });
      await this.#terminate(refusal, CloseCode.internalError);
      return;
    }
    if (starting.requested !== undefined) {
      await this.#terminate(starting.requested.reason, starting.requested.socketCode);
      return;
    }
    this.#phase = { kind: "ready" };
    this.#send("gateway.ready", { session: this.#sessionPayload() });
    for (const stamped of held.events) if (this.#isReady()) this.#forward(stamped);
    for (const raw of held.messages) if (this.#isReady()) void this.#onMessage(raw);
  }

  /**
   * Ends the session once: closes the Vox call, runs the closed hook and closes
   * the browser socket. Repeated calls share one outcome. A close requested
   * while the session hook runs is noted and applied when the hook accepts; if
   * the hook refuses, the refusal is the reason instead.
   *
   * @param reason - Why the session ends.
   * @param socketCode - The WebSocket close code for the browser.
   * @returns Resolves when the session is closed. Never rejects.
   */
  close(reason: string, socketCode: number = CloseCode.normal): Promise<void> {
    if (this.#phase.kind === "starting") {
      this.#phase.requested ??= { reason, socketCode };
      return this.#closed;
    }
    return this.#terminate(reason, socketCode);
  }

  #isReady(): boolean {
    return this.#phase.kind === "ready";
  }

  #terminate(reason: string, socketCode: number): Promise<void> {
    this.#phase = { kind: "ending" };
    if (this.#closing === undefined) {
      this.#closing = this.#runClose(reason, socketCode);
      void this.#closing.then(this.#markClosed);
    }
    return this.#closed;
  }

  async #runHook(): Promise<unknown> {
    if (this.#phase.kind !== "starting") return undefined;
    const { request } = this.#connection;
    try {
      if (this.#hooks.onSession === undefined) await this.#call.configure({});
      else await this.#hooks.onSession(request, this.#call);
      return undefined;
    } catch (failure) {
      this.#refused = true;
      return failure ?? new Error("the session hook failed");
    }
  }

  async #pump(): Promise<void> {
    try {
      for await (const event of this.#call.events()) this.#receive(event);
      await this.close("control_stream_ended");
    } catch (failure) {
      this.#hooks.report(failure);
      await this.close("control_stream_failed");
    }
  }

  async #runClose(reason: string, socketCode: number): Promise<void> {
    try {
      await this.#call.close(reason);
    } catch (failure) {
      this.#hooks.report(failure);
    }
    try {
      await this.#hooks.onSessionClosed?.({
        request: this.#connection.request,
        call: this.#call,
        reason,
      });
    } catch (failure) {
      this.#hooks.report(failure);
    }
    const { socket } = this.#connection;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(socketCode, closeReason(reason));
    }
    this.#hooks.released(this);
  }

  #sessionPayload(): JsonObject {
    const { sessionId, expiresAt, attachTtlSeconds, iceServers } = this.#bootstrap;
    return {
      sessionId,
      expiresAt,
      attachTtlSeconds,
      iceServers: iceServers.map((server) => ({
        urls: [...server.urls],
        ...optionalField("username", server.username),
        ...optionalField("credential", server.credential),
      })),
    };
  }

  #hold<Traffic>(queue: Traffic[], traffic: Traffic): void {
    if (queue.length >= SETUP_BUFFER_LIMIT) {
      void this.#terminate(SETUP_BUFFER_OVERFLOW_REASON, CloseCode.internalError);
      return;
    }
    queue.push(traffic);
  }

  #receive(event: RtcEvent): void {
    const { recognition } = this.#call;
    if (event.type === "closed" && this.#phase.kind === "starting") {
      void this.#terminate(event.reason, CloseCode.normal);
      return;
    }
    if (this.#phase.kind === "starting")
      this.#hold(this.#phase.held.events, { event, recognition });
    else if (this.#phase.kind === "ready") this.#forward({ event, recognition });
  }

  #forward({ event, recognition }: StampedEvent): void {
    try {
      const frame = toBrowserFrame(event, this.#bootstrap.sessionId, recognition);
      if (frame === undefined) return;
      const correlates = event.type === "answer" || event.type === "signaling_error";
      const requestId = correlates ? this.#pendingOfferId : undefined;
      if (correlates) this.#pendingOfferId = undefined;
      this.#send(frame.type, frame.payload, requestId);
      if (event.type === "closed") void this.close(event.reason);
    } catch (failure) {
      this.#hooks.report(failure);
    }
  }

  async #onMessage(raw: RawData): Promise<void> {
    if (this.#phase.kind === "starting") {
      this.#hold(this.#phase.held.messages, raw);
      return;
    }
    if (this.#phase.kind === "ending") return;
    let requestId: string | undefined;
    try {
      const message = parseBrowserMessage(rawText(raw));
      requestId = message.id;
      await this.#dispatch(message);
    } catch (failure) {
      if (failure instanceof RelayCommandError) requestId = failure.requestId ?? requestId;
      if (requestId !== undefined && this.#pendingOfferId === requestId) {
        this.#pendingOfferId = undefined;
      }
      this.#send(
        "gateway.error",
        {
          message: describeFailure(failure),
          ...(failure instanceof RelayCommandError && failure.code ? { code: failure.code } : {}),
        },
        requestId,
      );
    }
  }

  async #dispatch(message: BrowserMessage): Promise<void> {
    switch (message.kind) {
      case "offer":
        await this.#sendOffer(message);
        return;
      case "candidate":
        await this.#sendCandidate(message);
        return;
      case "close":
        await this.close(message.reason);
        return;
    }
  }

  async #sendOffer(message: OfferMessage): Promise<void> {
    if (this.#pendingOfferId !== undefined) {
      throw new RelayCommandError("An RTC offer is already pending");
    }
    this.#pendingOfferId = message.id;
    this.#generatedOffer = message.generation !== undefined;
    await this.#call.sendOffer(message.sdp, {
      restart: message.restart,
      generation: message.generation,
    });
  }

  async #sendCandidate(message: CandidateMessage): Promise<void> {
    if (this.#generatedOffer && message.generation === undefined) {
      throw new RelayCommandError(GENERATED_OFFER_REQUIRES_GENERATION, { code: "command_invalid" });
    }
    if (message.candidate === null) {
      await this.#call.sendCandidatesComplete(message.generation);
      return;
    }
    await this.#call.sendCandidate(message.candidate, message.generation);
  }

  #send(type: string, payload: JsonObject, requestId?: string): void {
    const { socket } = this.#connection;
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(encodeFrame(type, payload, requestId));
  }
}
