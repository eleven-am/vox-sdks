import { exit } from "node:process";
import { Client } from "../src/index.js";
import { FakeVox } from "../test/fake-vox.js";

const SAMPLE_RATE = 24000;

async function main(): Promise<void> {
  const fake = await FakeVox.start();
  fake.unary("HealthService.Health", () => ({ status: "ok", version: "fake" }));
  fake.serverStream("SynthesisService.Synthesize", (_request, call) => {
    const samples = Buffer.alloc(8);
    samples.writeFloatLE(1, 0);
    samples.writeFloatLE(-1, 4);
    call.write({ audio: samples, sample_rate: SAMPLE_RATE, is_final: true });
    call.end();
  });
  const client = new Client({ endpoint: fake.endpoint });
  try {
    const health = await client.health();
    const audio = await client.synthesizeAll("hello");
    const pcm = Buffer.from(audio.pcm16);
    console.log(`PASS health: ${health.status}`);
    console.log(
      `PASS synthesize: ${pcm.readInt16LE(0)} ${pcm.readInt16LE(2)} at ${audio.sampleRate} Hz`,
    );
  } catch (failure) {
    console.log(`FAIL fake check: ${failure instanceof Error ? failure.message : String(failure)}`);
    exit(1);
  } finally {
    client.close();
    await fake.stop();
  }
}

await main();
