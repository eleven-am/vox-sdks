import type { IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";
import type { JsonObject } from "../json.js";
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

interface HeldTraffic {
  readonly events: RtcEvent[];
  readonly messages: RawData[];
}

type Phase =
  | { readonly kind: "starting"; readonly setup: Promise<unknown>; readonly held: HeldTraffic }
  | { readonly kind: "ready" };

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
  #phase: Phase = { kind: "ready" };
  #pendingOfferId: string | undefined;
  #generatedOffer = false;
  #closing: Promise<void> | undefined;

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
  }

  /**
   * Starts relaying, runs the session hook (or sends Vox's default
   * `session_update` when there is none) and tells the browser it is ready. A
   * close requested meanwhile runs after the hook returns.
   *
   * @returns Resolves when the session is ready or has been closed.
   */
  async start(): Promise<void> {
    const setup = Promise.resolve().then(() => this.#runHook());
    const held: HeldTraffic = { events: [], messages: [] };
    this.#phase = { kind: "starting", setup, held };
    void this.#pump();
    this.#connection.socket.on("message", (raw) => void this.#onMessage(raw));
    const failure = await setup;
    this.#phase = { kind: "ready" };
    if (failure !== undefined) {
      const refusal = describeFailure(failure);
      this.#send("gateway.error", { message: refusal });
      await this.close(refusal, CloseCode.internalError);
      return;
    }
    if (this.#closing !== undefined) return;
    this.#send("gateway.ready", { session: this.#sessionPayload() });
    for (const event of held.events) this.#forward(event);
    for (const raw of held.messages) void this.#onMessage(raw);
  }

  /**
   * Ends the session once: closes the Vox call, runs the closed hook and closes
   * the browser socket. Repeated calls return the same promise. A close
   * requested while the session hook runs waits for the hook to return and then
   * runs, so the promise settles only once the session is closed.
   *
   * @param reason - Why the session ends.
   * @param socketCode - The WebSocket close code for the browser.
   * @returns Resolves when the session is closed. Never rejects.
   */
  close(reason: string, socketCode: number = CloseCode.normal): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    const afterSetup = this.#phase.kind === "starting" ? this.#phase.setup : Promise.resolve();
    this.#closing = afterSetup.then(() => this.#runClose(reason, socketCode));
    return this.#closing;
  }

  async #runHook(): Promise<unknown> {
    const { request } = this.#connection;
    try {
      if (this.#hooks.onSession === undefined) await this.#call.configure({});
      else await this.#hooks.onSession(request, this.#call);
      return undefined;
    } catch (failure) {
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
      void this.close(SETUP_BUFFER_OVERFLOW_REASON, CloseCode.internalError);
      return;
    }
    queue.push(traffic);
  }

  #receive(event: RtcEvent): void {
    if (this.#phase.kind === "starting") this.#hold(this.#phase.held.events, event);
    else this.#forward(event);
  }

  #forward(event: RtcEvent): void {
    try {
      const frame = toBrowserFrame(event, this.#bootstrap.sessionId);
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
