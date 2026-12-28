import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { Client, createRelay, type Relay, type RelayOptions } from "../src/index.js";
import { FakeVox } from "./fake-vox.js";
import { memberOf, ScriptedStream, type WireMessage } from "./scripted-stream.js";

export interface Frame {
  readonly id?: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

function toFrame(text: string): Frame {
  const frame = JSON.parse(text) as Record<string, unknown>;
  const { id, type } = frame as { id?: string; type: string };
  const payload = frame["data"] as Record<string, unknown>;
  return { ...(id === undefined ? {} : { id }), type, payload };
}

export class BrowserSocket {
  readonly frames: Frame[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly #socket: WebSocket;
  #cursor = 0;

  constructor(url: string) {
    this.#socket = new WebSocket(url);
    this.#socket.on("message", (raw) => this.frames.push(toFrame((raw as Buffer).toString())));
    this.closed = new Promise((resolve) => {
      this.#socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      this.#socket.on("error", () => undefined);
    });
  }

  async next(label: string, timeoutMs = 2000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    while (this.#cursor >= this.frames.length) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for browser frame: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return this.frames[this.#cursor++] as Frame;
  }

  async open(): Promise<void> {
    if (this.#socket.readyState !== WebSocket.OPEN) await once(this.#socket, "open");
  }

  sendRaw(text: string): void {
    this.#socket.send(text);
  }

  send(type: string, payload: Record<string, unknown>, id: string): void {
    // eslint-disable-next-line id-denylist -- key of the browser gateway frame
    this.#socket.send(JSON.stringify({ id, type, data: payload }));
  }

  close(): void {
    this.#socket.close();
  }
}

export interface RelayHarness {
  readonly fake: FakeVox;
  readonly vox: ScriptedStream;
  readonly relay: Relay;
  readonly server: Server;
  readonly errors: Error[];
  url(path?: string): string;
  stop(): Promise<void>;
}

export interface HarnessOptions extends Partial<Omit<RelayOptions, "client">> {
  readonly onVoxMessage?: (message: WireMessage, stream: ScriptedStream) => void;
  readonly createSession?: () => unknown;
  readonly answerSessionUpdate?: (message: WireMessage, stream: ScriptedStream) => void;
}

export async function startRelay(options: HarnessOptions = {}): Promise<RelayHarness> {
  const fake = await FakeVox.start();
  const errors: Error[] = [];
  fake.unary(
    "RtcService.CreateSession",
    options.createSession ??
      (() => ({
        session_id: "rtc_1",
        expires_at: "2026-12-28T12:00:00Z",
        attach_ttl_seconds: 120,
        ice_servers: [
          { urls: ["stun:turn.example.test:3478"] },
          { urls: ["turn:turn.example.test:3478"], username: "1:sub", credential: "pw" },
        ],
      })),
  );
  const vox = new ScriptedStream(fake, "RtcService.Control", (message, scripted) => {
    if (memberOf(message) === "attach")
      scripted.send({ attached: { session_id: "rtc_1", provider: "vox" } });
    if (memberOf(message) === "session_update") {
      (options.answerSessionUpdate ?? answerSessionUpdate)(message, scripted);
    }
    options.onVoxMessage?.(message, scripted);
  });
  const client = new Client({ endpoint: fake.endpoint });
  const relay = createRelay({ ...options, client, onError: (error) => errors.push(error) });
  const server = createServer();
  relay.attach(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    fake,
    vox,
    relay,
    server,
    errors,
    url: (path = "/api/vox/rtc") => `ws://127.0.0.1:${port}${path}`,
    stop: async () => {
      await relay.close("test_complete");
      client.close();
      await fake.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function connect(harness: RelayHarness): Promise<BrowserSocket> {
  const browser = new BrowserSocket(harness.url());
  await browser.open();
  return browser;
}

export function answerOffers(
  message: WireMessage,
  scripted: { send(message: object): void },
): void {
  if (memberOf(message) !== "offer") return;
  const { generation } = message["offer"] as { generation?: string };
  scripted.send({
    answer: {
      session_id: "rtc_1",
      answer: { type: "answer", sdp: "answer-sdp" },
      ...(generation ? { generation } : {}),
    },
  });
}

export function answerSessionUpdate(
  _message: WireMessage,
  scripted: { send(message: object): void },
): void {
  scripted.send({ conversation: { session_created: { sample_rate: 16000 } } });
}

export async function connectReady(harness: RelayHarness): Promise<BrowserSocket> {
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  await browser.next("session.created");
  return browser;
}
