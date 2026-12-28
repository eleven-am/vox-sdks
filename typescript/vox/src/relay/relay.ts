import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { Client } from "../client.js";
import { CloseCode } from "./browser-protocol.js";
import { RelaySession, type RelayClosedContext, type RelaySessionHooks } from "./session.js";
import type { RtcCall } from "../rtc/call.js";

const DEFAULT_RELAY_PATH = "/api/vox/rtc";

const DEFAULT_KEEP_ALIVE_MS = 30_000;

/** Configures a browser relay. */
export interface RelayOptions {
  /** The Vox client the relay creates sessions and attaches control streams with. The relay never closes it. */
  readonly client: Client;
  /** The WebSocket path browsers connect to. */
  readonly path?: string;
  /** True to relay browser data-channel events to the backend's control stream. */
  readonly browserEvents?: boolean;
  /**
   * Called once the control stream is attached and before the browser is told
   * the session is ready. Authenticate the user from `request` and refuse by
   * throwing: the browser then gets `gateway.error` and the session is closed.
   * Otherwise configure the conversation and drive responses with `call`. When
   * no hook is set, the relay sends a `session_update` with Vox's defaults first.
   * The relay consumes `call.events()`; watch the call with `call.observe`.
   */
  readonly onSession?: (request: IncomingMessage, call: RtcCall) => void | Promise<void>;
  /** Called once when a session ends, with the reason. */
  readonly onSessionClosed?: (context: RelayClosedContext) => void | Promise<void>;
  /** Receives failures that have no other caller, such as a setup failure or a hook that threw. It must not throw. */
  readonly onError?: (error: Error) => void;
  /** WebSocket ping interval; a browser that misses a pong is dropped. */
  readonly keepAliveIntervalMs?: number;
}

/** A browser relay for a Node HTTP server. */
export interface Relay {
  /**
   * Handles WebSocket upgrades on the relay path for a server.
   *
   * @param server - The HTTP server to listen on.
   * @returns A function that detaches the relay from the server.
   */
  attach(server: HttpServer): () => void;
  /**
   * Handles one upgrade request.
   *
   * @param request - The upgrade request.
   * @param socket - The raw socket.
   * @param head - The first bytes after the headers.
   * @returns True when the request was for the relay path and has been handled.
   */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /**
   * Closes every session and refuses new browsers. Does not close the Vox client.
   *
   * @param reason - Reported to hooks and sent as the WebSocket close reason.
   * @returns Resolves when every session has been closed.
   */
  close(reason?: string): Promise<void>;
}

function normalizePath(path: string): string {
  const normalized = `/${path}`.replace(/\/+/g, "/").replace(/\/$/, "");
  return normalized || "/";
}

function requestPath(request: IncomingMessage): string {
  const { pathname } = new URL(request.url ?? "/", "http://vox-relay.local");
  return pathname.replace(/\/$/, "") || "/";
}

function startKeepAlive(socket: WebSocket, intervalMs: number): () => void {
  let awaitingPong = false;
  const onPong = (): void => {
    awaitingPong = false;
  };
  socket.on("pong", onPong);
  const timer = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (awaitingPong) {
      socket.terminate();
      return;
    }
    awaitingPong = true;
    socket.ping();
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    socket.off("pong", onPong);
  };
}

function validatedInterval(value: number | undefined): number {
  if (value === undefined) return DEFAULT_KEEP_ALIVE_MS;
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError("keepAliveIntervalMs must be a positive finite number");
  }
  return value;
}

class NodeRelay implements Relay {
  readonly #options: RelayOptions;
  readonly #path: string;
  readonly #keepAliveMs: number;
  readonly #sockets = new WebSocketServer({ noServer: true });
  readonly #active = new Set<RelaySession>();
  readonly #opening = new Set<Promise<void>>();
  #shutdownReason: string | undefined;
  #closing: Promise<void> | undefined;

  constructor(options: RelayOptions) {
    this.#options = options;
    this.#path = normalizePath(options.path ?? DEFAULT_RELAY_PATH);
    this.#keepAliveMs = validatedInterval(options.keepAliveIntervalMs);
  }

  attach(server: HttpServer): () => void {
    const listener = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      this.handleUpgrade(request, socket, head);
    };
    server.on("upgrade", listener);
    return () => server.off("upgrade", listener);
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (requestPath(request) !== this.#path) return false;
    if (this.#shutdownReason !== undefined) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return true;
    }
    this.#sockets.handleUpgrade(request, socket, head, (browser) => {
      const opening = this.#open(browser, request);
      this.#opening.add(opening);
      void opening.finally(() => this.#opening.delete(opening));
    });
    return true;
  }

  close(reason = "relay_shutdown"): Promise<void> {
    this.#shutdownReason = reason;
    this.#closing ??= this.#closeAll(reason);
    return this.#closing;
  }

  async #closeAll(reason: string): Promise<void> {
    await Promise.all(
      [...this.#active].map((session) => session.close(reason, CloseCode.goingAway)),
    );
    await Promise.allSettled([...this.#opening]);
  }

  async #open(browser: WebSocket, request: IncomingMessage): Promise<void> {
    const live: { session?: RelaySession; browserClosed: boolean } = { browserClosed: false };
    const stopKeepAlive = startKeepAlive(browser, this.#keepAliveMs);
    browser.on("error", (failure) => this.#report(failure));
    browser.once("close", () => {
      stopKeepAlive();
      live.browserClosed = true;
      void live.session?.close("browser_disconnected");
    });
    try {
      const bootstrap = await this.#options.client.createRtcSession({
        browserEvents: this.#options.browserEvents,
      });
      const call = await this.#options.client.attachRtc(bootstrap.sessionId);
      live.session = new RelaySession({ socket: browser, request }, call, bootstrap, this.#hooks());
    } catch (failure) {
      this.#report(failure);
      browser.close(CloseCode.internalError, "RTC relay setup failed");
      return;
    }
    const { session } = live;
    this.#active.add(session);
    const terminal =
      this.#shutdownReason ?? (live.browserClosed ? "browser_disconnected" : undefined);
    if (terminal === undefined) await session.start();
    else await session.close(terminal, CloseCode.goingAway);
  }

  #hooks(): RelaySessionHooks {
    return {
      onSession: this.#options.onSession,
      onSessionClosed: this.#options.onSessionClosed,
      report: (failure) => this.#report(failure),
      released: (session) => this.#active.delete(session),
    };
  }

  #report(failure: unknown): void {
    this.#options.onError?.(failure instanceof Error ? failure : new Error(String(failure)));
  }
}

/**
 * Creates the browser relay for a Node HTTP server.
 *
 * The relay speaks the browser-to-gateway protocol of `@eleven-am/vox-rtc-client`
 * unchanged. Per browser WebSocket it creates a Vox RTC session, attaches the
 * control stream over gRPC and relays SDP, ICE and conversation events. The
 * browser talks only to the application's gateway and needs no ISIS token.
 *
 * @param options - The Vox client, path and hooks.
 * @returns The relay.
 * @throws {RangeError} When `keepAliveIntervalMs` is not a positive finite number.
 */
export function createRelay(options: RelayOptions): Relay {
  return new NodeRelay(options);
}
