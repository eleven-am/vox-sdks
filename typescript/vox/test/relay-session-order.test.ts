import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { WebSocket } from "ws";
import { EventStream } from "../src/event-stream.js";
import { RtcCall } from "../src/rtc/call.js";
import type { RtcEvent } from "../src/rtc/events.js";
import { RelaySession } from "../src/relay/session.js";
import { expectEqual } from "./expect.js";

class StubSocket extends EventEmitter {
  readonly readyState = WebSocket.OPEN;
  readonly sent: string[] = [];
  closedWith: { code: number; reason: string } | undefined;

  send(text: string): void {
    this.sent.push(text);
  }

  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
  }
}

interface Rig {
  readonly events: EventStream<RtcEvent>;
  readonly socket: StubSocket;
  readonly closedReasons: string[];
  readonly hookRuns: string[];
  readonly session: RelaySession;
}

function rig(hold: boolean): Rig {
  const events = new EventStream<RtcEvent>();
  const duplex = { write: () => Promise.resolve(), drain: () => Promise.resolve() };
  const call = new RtcCall(
    duplex as unknown as ConstructorParameters<typeof RtcCall>[0],
    events,
    "rtc_1",
  );
  const socket = new StubSocket();
  const closedReasons: string[] = [];
  const hookRuns: string[] = [];
  const session = new RelaySession(
    {
      socket: socket as unknown as WebSocket,
      request: new EventEmitter() as unknown as IncomingMessage,
    },
    call,
    { sessionId: "rtc_1", expiresAt: "", attachTtlSeconds: 1, iceServers: [] },
    {
      onSession: () => {
        hookRuns.push("hook");
        return hold ? new Promise<void>(() => undefined) : Promise.resolve();
      },
      onSessionClosed: (context) => void closedReasons.push(context.reason),
      report: () => undefined,
      released: () => undefined,
    },
  );
  return { events, socket, closedReasons, hookRuns, session };
}

const TURN = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("a typed closed and the end of the stream in one turn keep the closed reason", async () => {
  const pending = rig(true);
  const starting = pending.session.start();
  await TURN();
  pending.events.push({ type: "closed", reason: "expired" });
  pending.events.finish(undefined);
  await starting;
  expectEqual(
    "during a pending hook",
    "closed(expired) then finish in one turn",
    [pending.closedReasons, pending.socket.closedWith?.reason, pending.socket.sent],
    [["expired"], "expired", []],
  );
});

test("a stream that ended with a typed closed before start closes with that reason and never runs the hook", async () => {
  const early = rig(false);
  early.events.push({ type: "closed", reason: "expired" });
  early.events.finish(undefined);
  await early.session.start();
  expectEqual(
    "before start",
    "closed(expired) and finish before the session starts",
    [early.closedReasons, early.hookRuns, early.socket.sent],
    [["expired"], [], []],
  );
});

test("a bare end of the stream during a pending hook still ends the session promptly", async () => {
  const bare = rig(true);
  const starting = bare.session.start();
  await TURN();
  bare.events.finish(undefined);
  await starting;
  expectEqual("bare EOF", "finish(undefined) during a pending hook", bare.closedReasons, [
    "control_stream_ended",
  ]);
});
