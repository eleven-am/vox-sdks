import type { IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";
import type { JsonObject } from "../json.js";
import type { RtcBootstrap } from "../rtc/bootstrap.js";
import type { RtcCall } from "../rtc/call.js";
import type { RtcEvent } from "../rtc/events.js";
import {
  encodeFrame,
  parseBrowserMessage,
  RelayCommandError,
  type BrowserMessage,
  type CandidateMessage,
  type OfferMessage,
} from "./browser-protocol.js";
import { toBrowserFrame } from "./server-events.js";

/** What a relay hook is told about a browser session. */
export interface RelaySessionContext {
  /** The HTTP upgrade request the browser connected with; authenticate the user from it. */
  readonly request: IncomingMessage;
  /** The attached control stream. Configure the conversation and drive responses with it. */
  readonly call: RtcCall;
}

/** A {@link RelaySessionContext} with the reason the session ended. */
export interface RelayClosedContext extends RelaySessionContext {
  readonly reason: string;
}

/** The hooks a session reports to; supplied by the relay. */
export interface RelaySessionHooks {
  readonly onSessionCreated?: ((context: RelaySessionContext) => void | Promise<void>) | undefined;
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
 * the attached Vox control stream.
 */
export class RelaySession {
  readonly #connection: BrowserConnection;
  readonly #call: RtcCall;
  readonly #bootstrap: RtcBootstrap;
  readonly #hooks: RelaySessionHooks;
  #stopObserving: (() => void) | undefined;
  #pendingOfferId: string | undefined;
  #generatedOffer = false;
  #setupPending = false;
  #deferredReason: string | undefined;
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
   * Starts relaying, runs the creation hook and tells the browser it is ready.
   * A close requested meanwhile runs after the hook returns.
   *
   * @returns Resolves when the session is ready or has been closed.
   */
  async start(): Promise<void> {
    this.#setupPending = true;
    this.#stopObserving = this.#call.observe({
      event: (event) => this.#forward(event),
      end: (failure) => {
        const reason = failure ? "control_stream_failed" : "control_stream_ended";
        void this.close(reason);
      },
    });
    this.#connection.socket.on("message", (raw) => void this.#onMessage(raw));
    try {
      await this.#hooks.onSessionCreated?.(this.#context());
    } catch (failure) {
      this.#setupPending = false;
      this.#deferredReason = undefined;
      this.#send("gateway.error", { message: describeFailure(failure) });
      await this.close("session_created_hook_failed", 1011);
      return;
    }
    this.#setupPending = false;
    if (this.#deferredReason !== undefined) {
      await this.close(this.#deferredReason);
      return;
    }
    this.#send("gateway.ready", { session: this.#sessionPayload() });
  }

  /**
   * Ends the session once: closes the Vox call, runs the closed hook and closes
   * the browser socket. Repeated calls return the same promise. A close
   * requested while the creation hook runs is deferred until it returns.
   *
   * @param reason - Why the session ends.
   * @param socketCode - The WebSocket close code for the browser.
   * @returns Resolves when the session is closed. Never rejects.
   */
  close(reason: string, socketCode = 1000): Promise<void> {
    if (this.#setupPending) {
      this.#deferredReason ??= reason;
      return Promise.resolve();
    }
    this.#closing ??= this.#runClose(reason, socketCode);
    return this.#closing;
  }

  async #runClose(reason: string, socketCode: number): Promise<void> {
    this.#stopObserving?.();
    try {
      await this.#call.close(reason);
    } catch (failure) {
      this.#hooks.report(failure);
    }
    try {
      await this.#hooks.onSessionClosed?.({ ...this.#context(), reason });
    } catch (failure) {
      this.#hooks.report(failure);
    }
    const { socket } = this.#connection;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(socketCode, closeReason(reason));
    }
    this.#hooks.released(this);
  }

  #context(): RelaySessionContext {
    return { request: this.#connection.request, call: this.#call };
  }

  #sessionPayload(): JsonObject {
    const { sessionId, expiresAt, attachTtlSeconds, iceServers } = this.#bootstrap;
    return {
      sessionId,
      expiresAt,
      attachTtlSeconds,
      iceServers: iceServers.map((server) => ({
        urls: [...server.urls],
        ...(server.username === undefined ? {} : { username: server.username }),
        ...(server.credential === undefined ? {} : { credential: server.credential }),
      })),
    };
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
