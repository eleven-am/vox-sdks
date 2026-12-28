import { test } from "node:test";
import { DuplexCall } from "../src/duplex.js";
import { attachRtc } from "../src/rtc/call.js";
import type { Transport } from "../src/transport.js";
import { expectEqual } from "./expect.js";
import { StalledStream } from "./stalled-stream.js";

class AnsweringStream extends StalledStream {
  override write(message: unknown, done?: () => void): boolean {
    super.write(message);
    this.emit("data", { msg: "attached", attached: { session_id: "rtc_1" } });
    this.emit("data", { msg: "closed", closed: { reason: "expired" } });
    this.emit("end");
    done?.();
    return true;
  }
}

test("a closed event delivered with the attach answer, before the call object exists, is kept", async () => {
  const transport = {
    duplex: (_method: unknown, handlers: ConstructorParameters<typeof DuplexCall>[1]) =>
      Promise.resolve(new DuplexCall(new AnsweringStream().asClientStream(), handlers)),
  } as unknown as Transport;
  const call = await attachRtc(transport, "rtc_1");
  expectEqual(
    "close reason",
    "attached, closed(expired) and EOF in one write",
    call.closeReason,
    "expired",
  );
});
