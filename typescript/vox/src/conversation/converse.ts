import { pcmSampleRate } from "../sample-rate.js";
import type { DuplexCall } from "../duplex.js";
import { rejectedError } from "../errors.js";
import type { EventStream, Observable } from "../event-stream.js";
import { openWithHandshake } from "../open-stream.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import type { WaitOptions } from "../await-event.js";
import type {
  WireConverseClientMessage,
  WireConverseServerMessage,
} from "../wire/conversation-messages.js";
import { ConversationApi, recognitionOf } from "./api.js";
import type { ConversationCommand, SessionConfig } from "./commands.js";
import { decodeConversationMessage, errorCodeOf } from "./decode.js";
import { encodeCommand } from "./encode.js";
import type { ConversationEvent } from "./events.js";

const DEFAULT_SESSION_TIMEOUT_MS = 5_000;
const BYTES_PER_SAMPLE = 2;
const MAX_CHUNKS_PER_SECOND = 5;

type ConverseCall = DuplexCall<WireConverseClientMessage, WireConverseServerMessage>;

/**
 * A live PCM conversation over `ConversationService.Converse`.
 *
 * The call ends with its stream; there is no reconnect. The caller is the audio
 * player and must obey `audio_suspend`, `audio_resume` and `audio_clear`. The
 * device must perform echo cancellation before audio is sent. Commands after
 * the stream ends reject with `closed`.
 */
export class Conversation extends ConversationApi<ConversationEvent> {
  readonly #call: ConverseCall;

  /**
   * Wraps an opened call. Use {@link converse} to open one.
   *
   * @param call - The opened duplex call.
   * @param events - The stream its messages are pushed into.
   * @param config - The settings the session was opened with.
   */
  constructor(call: ConverseCall, events: EventStream<ConversationEvent>, config: SessionConfig) {
    super(events, call, recognitionOf(config), config.sampleRate || undefined);
    this.#call = call;
  }

  /**
   * Sends microphone audio.
   *
   * @param pcm16 - Little-endian 16-bit mono PCM, after echo cancellation.
   * @param sampleRate - Overrides the session sample rate for this chunk (8000 to 48000 Hz).
   * @throws {RangeError} When `sampleRate` is not an integer from 8000 to 48000 or differs from
   *   the session rate, or the chunk is empty, ends inside a sample or is longer than 200 ms.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the audio.
   */
  async sendAudio(pcm16: Uint8Array, sampleRate?: number): Promise<void> {
    const rate = pcmSampleRate(sampleRate);
    this.#checkChunk(pcm16, rate);
    await this.#call.write({ audio_append: { pcm16, sample_rate: rate } });
  }

  #checkChunk(pcm16: Uint8Array, rate: number): void {
    const sessionRate = this.sessionSampleRate;
    if (rate !== 0 && rate !== sessionRate) {
      throw new RangeError(
        `PCM sampleRate ${String(rate)} must match the session rate ${String(sessionRate)}`,
      );
    }
    const longest = (sessionRate * BYTES_PER_SAMPLE) / MAX_CHUNKS_PER_SECOND;
    if (pcm16.length === 0 || pcm16.length % BYTES_PER_SAMPLE !== 0 || pcm16.length > longest) {
      throw new RangeError(
        `PCM must be complete 16-bit samples, 1 to ${String(longest)} bytes (200 ms), got ${String(pcm16.length)}`,
      );
    }
  }

  /**
   * Half-closes the call and waits up to 5 seconds for Vox to drain and end the
   * stream, then cancels it. Safe to call again.
   *
   * @returns Resolves when the stream has ended.
   */
  close(): Promise<void> {
    return this.endCall();
  }

  protected async send(command: ConversationCommand): Promise<void> {
    await this.#call.write(encodeCommand(command));
  }

  protected conversationEvents(): Observable<ConversationEvent> {
    return this;
  }
}

function acceptSessionCreated(message: WireConverseServerMessage): true | undefined {
  if (message.msg === "session_created") return true;
  if (message.msg !== "error" || message.error === undefined) return undefined;
  const { code, message: text, recoverable } = message.error;
  throw rejectedError(errorCodeOf(code), text, recoverable);
}

/**
 * Opens a PCM conversation: opens the stream, sends the session update first
 * and waits for `session_created`.
 *
 * @param transport - The Vox channel.
 * @param config - The session settings.
 * @param options - `timeoutMs`: how long to wait for `session_created` (default 5000).
 * @returns The conversation handle.
 * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc`, `timeout` ("session created"),
 *   `closed` when the stream ends first, or `rejected` when Vox answers with an error event.
 */
export async function converse(
  transport: Transport,
  config: SessionConfig,
  options: WaitOptions = {},
): Promise<Conversation> {
  const opened = await openWithHandshake(transport, {
    method: methods.converse,
    first: encodeCommand({ type: "configure", config }),
    accept: acceptSessionCreated,
    decode: decodeConversationMessage,
    wait: { timeoutMs: options.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS, what: "session created" },
  });
  return new Conversation(opened.call, opened.events, config);
}
