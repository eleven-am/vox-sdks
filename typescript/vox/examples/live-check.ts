import { randomUUID } from "node:crypto";
import { env, exit } from "node:process";
import {
  Client,
  EncodedFormat,
  isVoxError,
  type Conversation,
  type ConversationEvent,
  type TokenSource,
} from "../src/index.js";
import { isisTokenSource } from "./isis-token.js";
import { wavFromPcm16 } from "./wav.js";

const ENDPOINT = "https://vox.horus.maix.ovh";
const PHRASE = "This is a Vox SDK check.";
const SILENCE_MS = 1500;
const FRAME_MS = 20;
const EVENT_TIMEOUT_MS = 30_000;

interface Synthesized {
  readonly pcm16: Uint8Array;
  readonly sampleRate: number;
}

function describeFailure(failure: unknown): string {
  if (isVoxError(failure)) return failure.message;
  return failure instanceof Error ? failure.message : String(failure);
}

class Report {
  failures = 0;

  async step(name: string, run: () => Promise<string | undefined>): Promise<void> {
    try {
      const note = await run();
      console.log(note ? `PASS ${name}: ${note}` : `PASS ${name}`);
    } catch (failure) {
      this.failures += 1;
      console.log(`FAIL ${name}: ${describeFailure(failure)}`);
    }
  }
}

function requireEnv(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function frames(pcm16: Uint8Array, sampleRate: number): Uint8Array[] {
  const frameBytes = ((sampleRate * FRAME_MS) / 1000) * 2;
  const pieces: Uint8Array[] = [];
  for (let offset = 0; offset < pcm16.byteLength; offset += frameBytes) {
    pieces.push(pcm16.subarray(offset, offset + frameBytes));
  }
  return pieces;
}

async function paced(conversation: Conversation, pieces: Uint8Array[]): Promise<void> {
  for (const piece of pieces) {
    await conversation.sendAudio(piece);
    await new Promise((resolve) => setTimeout(resolve, FRAME_MS));
  }
}

function withDeadline<Value>(wait: Promise<Value>, what: string): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no ${what} within ${EVENT_TIMEOUT_MS} ms`)),
      EVENT_TIMEOUT_MS,
    );
  });
  return Promise.race([wait, expired]).finally(() => clearTimeout(timer));
}

async function nextOfType<Type extends ConversationEvent["type"]>(
  events: AsyncIterator<ConversationEvent>,
  type: Type,
): Promise<Extract<ConversationEvent, { type: Type }>> {
  const search = async (): Promise<Extract<ConversationEvent, { type: Type }>> => {
    for (;;) {
      const next = await events.next();
      if (next.done) throw new Error(`stream ended before ${type}`);
      if (next.value.type === type) return next.value as Extract<ConversationEvent, { type: Type }>;
    }
  };
  return withDeadline(search(), type);
}

async function pcmCall(client: Client, audio: Synthesized): Promise<string> {
  const conversation = await client.converse({ sampleRate: audio.sampleRate });
  const events = conversation.events()[Symbol.asyncIterator]();
  try {
    await paced(conversation, frames(audio.pcm16, audio.sampleRate));
    await paced(
      conversation,
      frames(new Uint8Array(((audio.sampleRate * SILENCE_MS) / 1000) * 2), audio.sampleRate),
    );
    const done = await nextOfType(events, "transcript_done");
    const spoken = await conversation.speakText("Thanks, the check works.");
    if (spoken.kind === "rejected") throw new Error(`Vox rejected the reply: ${spoken.message}`);
    await nextOfType(events, "response_done");
    return `transcript "${done.transcript}"`;
  } finally {
    await conversation.close();
  }
}

async function streamCall(client: Client, audio: Synthesized): Promise<string> {
  const stream = await client.streamTranscription({ sampleRate: audio.sampleRate });
  const { input } = stream;
  for (const piece of frames(audio.pcm16, audio.sampleRate)) await input.sendPcm(piece);
  await input.finish();
  for await (const event of stream.events()) {
    if (event.type === "final") return `final "${event.text}"`;
    if (event.type === "error") throw new Error(event.message);
  }
  throw new Error("stream ended without a final transcript");
}

async function rtcCall(client: Client): Promise<string> {
  const bootstrap = await client.createRtcSession();
  const call = await client.attachRtc(bootstrap.sessionId);
  await call.close("live_check_done");
  return `session ${bootstrap.sessionId}`;
}

async function cloneVoice(client: Client, audio: Synthesized): Promise<string> {
  const created = await client.createVoice(
    `sdk-check-${randomUUID()}`,
    wavFromPcm16(audio.pcm16, audio.sampleRate),
    { formatHint: "wav" },
  );
  const deleted = await client.deleteVoice(created.voice.id);
  if (!deleted.deleted) throw new Error(`voice ${created.voice.id} was not deleted`);
  return `created and deleted ${created.voice.id}`;
}

function tokenSourceFromEnvironment(): TokenSource | undefined {
  try {
    return isisTokenSource(requireEnv("VOX_LIVE_CLIENT_ID"), requireEnv("VOX_LIVE_CLIENT_SECRET"));
  } catch (failure) {
    console.log(`FAIL configuration: ${describeFailure(failure)}`);
    return undefined;
  }
}

async function main(): Promise<void> {
  const tokenSource = tokenSourceFromEnvironment();
  if (tokenSource === undefined) exit(1);
  const client = new Client({ endpoint: ENDPOINT, tokenSource });
  const report = new Report();
  let audio: Synthesized | undefined;
  const withAudio = (use: (audio: Synthesized) => Promise<string | undefined>) => () => {
    if (!audio) return Promise.reject(new Error("skipped: no synthesized audio"));
    return use(audio);
  };

  await report.step("health", async () => (await client.health()).status);
  await report.step("list models", async () => `${(await client.listModels()).length} models`);
  await report.step("mp3", async () => {
    const audioFile = await client.synthesizeFile(PHRASE, EncodedFormat.MP3);
    const header = Buffer.from(audioFile.subarray(0, 3));
    if (
      header.toString("ascii") !== "ID3" &&
      !(header.length >= 2 && (header.readUInt16BE() & 0xffe0) === 0xffe0)
    )
      throw new Error("Missing MP3 header");
    return "MP3";
  });
  await report.step("synthesize", async () => {
    audio = await client.synthesizeAll(PHRASE);
    return `${audio.pcm16.byteLength} bytes at ${audio.sampleRate} Hz`;
  });
  await report.step(
    "transcribe",
    withAudio(async (synthesized) => {
      const transcript = await client.transcribe(
        wavFromPcm16(synthesized.pcm16, synthesized.sampleRate),
        { formatHint: "wav" },
      );
      if (!transcript.text.toLowerCase().includes("check"))
        throw new Error(`text "${transcript.text}" does not contain "check"`);
      return `"${transcript.text}"`;
    }),
  );
  await report.step(
    "stream transcription",
    withAudio((synthesized) => streamCall(client, synthesized)),
  );
  await report.step(
    "pcm call",
    withAudio((synthesized) => pcmCall(client, synthesized)),
  );
  await report.step("rtc session", () => rtcCall(client));
  await report.step("list voices", async () => `${(await client.listVoices()).length} voices`);
  if (env["VOX_LIVE_ADMIN"] === "1") {
    await report.step(
      "clone and delete voice",
      withAudio((synthesized) => cloneVoice(client, synthesized)),
    );
  }
  client.close();
  if (report.failures > 0) exit(1);
}

await main();
