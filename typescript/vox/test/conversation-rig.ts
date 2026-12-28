import { Client, type Conversation } from "../src/index.js";
import { FakeVox } from "./fake-vox.js";
import { memberOf, ScriptedStream, type WireMessage } from "./scripted-stream.js";

export const CREATED = { session_created: { sample_rate: 16000, turn_profile: "headset" } };

export class ConversationRig {
  fake!: FakeVox;
  client!: Client;
  stream!: ScriptedStream;

  async start(): Promise<void> {
    this.fake = await FakeVox.start();
    this.client = new Client({ endpoint: this.fake.endpoint });
  }

  async stop(): Promise<void> {
    this.client.close();
    await this.fake.stop();
  }

  serve(onMessage?: (message: WireMessage, scripted: ScriptedStream) => void): void {
    this.stream = new ScriptedStream(
      this.fake,
      "ConversationService.Converse",
      (message, scripted) => {
        if (memberOf(message) === "session_update") scripted.send(CREATED);
        onMessage?.(message, scripted);
      },
    );
  }

  open(): Promise<Conversation> {
    return this.client.converse({ sttModel: "parakeet", sampleRate: 16000 });
  }
}
