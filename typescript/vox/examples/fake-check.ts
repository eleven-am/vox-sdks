import { exit } from "node:process";
import { Client } from "../src/index.js";
import { FakeVox } from "../test/fake-vox.js";
import { memberOf, ScriptedStream } from "../test/scripted-stream.js";

const SAMPLE_RATE = 24000;

function serveFake(fake: FakeVox): void {
  fake.unary("HealthService.Health", () => ({ status: "ok", version: "fake" }));
  fake.serverStream("SynthesisService.Synthesize", (_request, call) => {
    const samples = Buffer.alloc(8);
    samples.writeFloatLE(1, 0);
    samples.writeFloatLE(-1, 4);
    call.write({ audio: samples, sample_rate: SAMPLE_RATE, is_final: true });
    call.end();
  });
  new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) === "session_update") scripted.send({ session_created: {} });
    if (memberOf(message) === "response_start") {
      const start = message["response_start"] as { generation_id: string };
      scripted.send({
        response_created: { response_id: "r1", generation_id: start.generation_id, output: {} },
      });
    }
  });
}

async function check(client: Client): Promise<void> {
  const health = await client.health();
  console.log(`PASS health: ${health.status}`);
  const audio = await client.synthesizeAll("hello");
  const pcm = Buffer.from(audio.pcm16);
  console.log(
    `PASS synthesize: ${pcm.readInt16LE(0)} ${pcm.readInt16LE(2)} at ${audio.sampleRate} Hz`,
  );
  const conversation = await client.converse({ sampleRate: 16000 });
  const outcome = await conversation.speakText("hello");
  console.log(`PASS conversation: ${outcome.kind}`);
  await conversation.close();
}

async function main(): Promise<void> {
  const fake = await FakeVox.start();
  serveFake(fake);
  const client = new Client({ endpoint: fake.endpoint });
  try {
    await check(client);
  } catch (failure) {
    console.log(`FAIL fake check: ${failure instanceof Error ? failure.message : String(failure)}`);
    exit(1);
  } finally {
    client.close();
    await fake.stop();
  }
}

await main();
