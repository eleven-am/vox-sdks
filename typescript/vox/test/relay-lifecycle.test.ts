import { afterEach, test } from "node:test";
import { WebSocket } from "ws";
import type { RelayClosedContext } from "../src/index.js";
import { expectEqual } from "./expect.js";
import { fail } from "./fake-vox.js";
import { connect, startRelay, type RelayHarness } from "./relay-harness.js";
import { until } from "./scripted-stream.js";

let harness: RelayHarness | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

test("rtc.close from the browser closes the Vox call and the socket", async () => {
  const closed: RelayClosedContext[] = [];
  harness = await startRelay({ onSessionClosed: (context) => void closed.push(context) });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.send("rtc.close", { reason: "user_hangup" }, "close-1");
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  const outcome = await browser.closed;
  expectEqual("close message", "user_hangup", harness.vox.received.at(-1), {
    close: { reason: "user_hangup" },
    msg: "close",
  });
  expectEqual("socket close", "user_hangup", outcome, { code: 1000, reason: "user_hangup" });
  expectEqual(
    "closed hook",
    "user_hangup",
    closed.map((context) => (context as unknown as { reason: string }).reason),
    ["user_hangup"],
  );
});

test("a Vox closed event is forwarded as rtc.session.closed and ends the socket", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  harness.vox.send({ closed: { session_id: "rtc_1", reason: "peer_failed" } });
  const frame = await browser.next("rtc.session.closed");
  expectEqual("closed frame", "peer_failed", frame, {
    type: "rtc.session.closed",
    payload: { session_id: "rtc_1", reason: "peer_failed" },
  });
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  expectEqual("socket close", "peer_failed", await browser.closed, {
    code: 1000,
    reason: "peer_failed",
  });
});

test("a browser disconnect closes the Vox call and runs the closed hook", async () => {
  const closed: string[] = [];
  harness = await startRelay({ onSessionClosed: (context) => void closed.push(context.reason) });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.close();
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  await until("closed hook", () => closed.length === 1);
  expectEqual("hook reason", "browser closed", closed, ["browser_disconnected"]);
  expectEqual("close at Vox", "browser closed", harness.vox.received.at(-1), {
    close: { reason: "browser_disconnected" },
    msg: "close",
  });
});

test("a failure to create the session closes the socket with 1011 and reports the error", async () => {
  harness = await startRelay({
    createSession: () => {
      throw fail(14, "vox down");
    },
  });
  const browser = await connect(harness);
  const outcome = await browser.closed;
  expectEqual(
    "socket close",
    "CreateSession failed",
    [outcome.code, outcome.reason, harness.errors.length],
    [1011, "RTC relay setup failed", 1],
  );
});

test("relay.close closes active sessions and refuses new browsers", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const closing = harness.relay.close("deploy");
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  await closing;
  expectEqual("socket close", "deploy", await browser.closed, { code: 1001, reason: "deploy" });
  const refused = await new Promise<number>((resolve) => {
    const rejected = new WebSocket(harness?.url() ?? "");
    rejected.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
    rejected.on("error", () => undefined);
  });
  expectEqual("new browser", "after close", refused, 503);
});
