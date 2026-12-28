import { awaitEvent } from "../await-event.js";
import type { DuplexCall } from "../duplex.js";
import {
  EventStream,
  type EventObserver,
  type Observable,
  type Unsubscribe,
} from "../event-stream.js";
import { protocolError, type VoxError } from "../errors.js";
import type { Transport } from "../transport.js";
import { methods } from "../rpc.js";
import type {
  WireConverseClientMessage,
  WireConverseServerMessage,
} from "../wire/conversation-messages.js";
import { ConversationApi } from "./api.js";
import type { ConversationCommand, SessionConfig } from "./commands.js";
import { decodeConversationMessage } from "./decode.js";
import { encodeCommand } from "./encode.js";
import type { ConversationEvent } from "./events.js";

const DEFAULT_SESSION_TIMEOUT_MS = 5_000;

/** How long `close()` waits for the server to drain before cancelling the call. */
const DRAIN_TIMEOUT_MS = 10_000;

type ConverseCall = DuplexCall<WireConverseClientMessage, WireConverseServerMessage>;

/**
 * A live PCM conversation over `ConversationService.Converse`.
 *
 * The call ends with its stream; there is no reconnect. The caller is the audio
 * player and must obey `audio_suspend`, `audio_resume` and `audio_clear`. The
 * device must perform echo cancellation before audio is sent. Commands after
 * the stream ends reject with `closed`.
 */
export class Conversation extends ConversationApi {
  readonly #call: ConverseCall;
  readonly #stream: EventStream<ConversationEvent>;

  /**
   * Wraps an opened call. Use {@link converse} to open one.
   *
   * @param call - The opened duplex call.
   * @param stream - The stream its messages are pushed into.
   */
  constructor(call: ConverseCall, stream: EventStream<ConversationEvent>) {
    super();
    this.#call = call;
    this.#stream = stream;
  }

  /**
   * The ordered conversation events, including `session_created`. It can be
   * iterated once and ends, or rejects with the failure, when the stream ends.
   * Events buffer until consumed, so the caller must consume them.
   *
   * @returns The event stream.
   */
  events(): AsyncIterable<ConversationEvent> {
    return this.#stream;
  }

  /**
   * Observes events without consuming them, alongside {@link events}.
   *
   * @param observer - Receives each event synchronously and the end of the stream.
   * @returns A function that stops the observation.
   */
  observe(observer: EventObserver<ConversationEvent>): Unsubscribe {
    return this.#stream.observe(observer);
  }

  /**
   * Sends microphone audio.
   *
   * @param pcm16 - Little-endian 16-bit mono PCM, after echo cancellation.
   * @param sampleRate - Overrides the session sample rate for this chunk.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the audio.
   */
  sendAudio(pcm16: Uint8Array, sampleRate?: number): Promise<void> {
    return this.#call.write({ audio_append: { pcm16, sample_rate: sampleRate ?? 0 } });
  }

  /**
   * Half-closes the call and waits for Vox to drain and end the stream. If Vox
   * has not ended it after a bounded wait, the call is cancelled.
   *
   * @returns Resolves when the stream has ended.
   */
  async close(): Promise<void> {
    await this.#call.drain(DRAIN_TIMEOUT_MS);
  }

  protected send(command: ConversationCommand): Promise<void> {
    return this.#call.write(encodeCommand(command));
  }

  protected conversationEvents(): Observable<ConversationEvent> {
    return this.#stream;
  }
}

function pushDecoded(
  message: WireConverseServerMessage,
  stream: EventStream<ConversationEvent>,
  call: ConverseCall | undefined,
): void {
  try {
    stream.push(decodeConversationMessage(message));
  } catch (failure) {
    stream.finish(failure as VoxError);
    call?.cancel();
  }
}

/**
 * Opens a PCM conversation: opens the stream, sends the session update first
 * and waits for `session_created`.
 *
 * @param transport - The Vox channel.
 * @param config - The session settings.
 * @param timeoutMs - How long to wait for `session_created`.
 * @returns The conversation handle.
 * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc`, `timeout` ("session created"),
 *   `closed` when the stream ends first, or `protocol` when Vox answers with an error event.
 */
export async function converse(
  transport: Transport,
  config: SessionConfig,
  timeoutMs: number = DEFAULT_SESSION_TIMEOUT_MS,
): Promise<Conversation> {
  const stream = new EventStream<ConversationEvent>();
  const live: { call?: ConverseCall } = {};
  const call = await transport.duplex(methods.converse, {
    message: (message) => pushDecoded(message, stream, live.call),
    end: (failure) => stream.finish(failure),
  });
  live.call = call;
  const wait = awaitEvent(
    stream,
    (event) => {
      if (event.type === "session_created") return event;
      if (event.type === "error") {
        throw protocolError(`Vox refused the session (${event.message})`);
      }
      return undefined;
    },
    { timeoutMs, what: "session created" },
  );
  try {
    await call.write(encodeCommand({ type: "configure", config }));
    await wait.outcome;
  } catch (failure) {
    wait.dispose();
    call.cancel();
    throw failure;
  }
  return new Conversation(call, stream);
}
