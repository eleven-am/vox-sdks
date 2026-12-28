import { randomUUID } from "node:crypto";
import { awaitEvent, type WaitOptions } from "../await-event.js";
import type { Drainable } from "../duplex.js";
import type { EventObserver, EventStream, Observable, Unsubscribe } from "../event-stream.js";
import type {
  ConversationCommand,
  ResponseOutputOptions,
  ResponseStart,
  SessionConfig,
} from "./commands.js";
import type { ConversationEvent, ErrorCode, ResponseOutput } from "./events.js";

const DEFAULT_START_TIMEOUT_MS = 10_000;

/** How long closing a call waits for Vox to end the stream before cancelling it. */
const CLOSE_TIMEOUT_MS = 5_000;

/** Vox accepted the response start. */
export interface ResponseAccepted {
  readonly kind: "accepted";
  readonly generationId: string;
  readonly responseId: string;
  readonly output: ResponseOutput;
}

/** Vox rejected the response start with a correlated error. */
export interface ResponseRejected {
  readonly kind: "rejected";
  readonly generationId: string;
  readonly code: ErrorCode;
  readonly message: string;
  readonly recoverable: boolean;
}

/** The answer to a response start. */
export type ResponseStartOutcome = ResponseAccepted | ResponseRejected;

/** The recognition options a configuration asked Vox for. */
export interface RecognitionOptions {
  readonly includeWordTimestamps: boolean;
  readonly speechContext: boolean;
}

/** The recognition options of a session nobody configured. */
export const NO_RECOGNITION: RecognitionOptions = {
  includeWordTimestamps: false,
  speechContext: false,
};

/** Options for {@link ConversationApi.speakText}. */
export interface SpeakOptions extends WaitOptions {
  readonly generationId?: string;
  readonly allowInterruptions?: boolean;
  readonly output?: ResponseOutputOptions;
}

function outcomeFor(
  generationId: string,
  event: ConversationEvent,
): ResponseStartOutcome | undefined {
  if (event.type === "response_created" && event.generationId === generationId) {
    return { kind: "accepted", generationId, responseId: event.responseId, output: event.output };
  }
  if (event.type === "error" && event.generationId === generationId) {
    const { code, message, recoverable } = event;
    return { kind: "rejected", generationId, code, message, recoverable };
  }
  return undefined;
}

/**
 * The conversation commands, events and response helpers shared by the PCM call
 * and the WebRTC call. Subclasses supply the transport.
 */
export abstract class ConversationApi<Event extends { readonly type: string }> {
  readonly #stream: EventStream<Event>;
  readonly #ending: Drainable;
  #closing: Promise<void> | undefined;
  readonly #expectedSessions: RecognitionOptions[] = [];

  /**
   * Wraps an opened call.
   *
   * @param stream - The events of the call.
   * @param ending - The call, for half-closing and waiting on it.
   */
  protected constructor(stream: EventStream<Event>, ending: Drainable) {
    this.#stream = stream;
    this.#ending = ending;
  }

  /** Sends one command; rejects with `closed` once the call has ended. */
  protected abstract send(command: ConversationCommand): Promise<void>;

  /** The conversation events of this call, for correlating command answers. */
  protected abstract conversationEvents(): Observable<ConversationEvent>;

  /**
   * The ordered events of the call. It can be iterated once; it ends when the
   * stream ends and rejects with the failure if the stream failed. Events
   * buffer until consumed, and when 4,096 are waiting the call ends and the
   * iteration rejects with `closed` ("event consumer stalled"), so a caller that
   * uses only {@link ConversationApi.observe} must still drain this.
   *
   * @returns The event stream.
   */
  events(): AsyncIterable<Event> {
    return this.#stream;
  }

  /**
   * Observes events without consuming them, alongside {@link ConversationApi.events}.
   * An observer must not throw; an exception it throws is rethrown as an uncaught
   * exception and does not affect the call.
   *
   * @param observer - Receives each event synchronously and the end of the stream.
   * @returns A function that stops the observation.
   */
  observe(observer: EventObserver<Event>): Unsubscribe {
    return this.#stream.observe(observer);
  }

  /**
   * Ends the call: sends the farewell, half-closes and waits for Vox to end the
   * stream, all within 5 seconds in total, then cancels it. Every call shares
   * one close, so the farewell is sent once.
   *
   * @param farewell - Sends the last message, if the call has one.
   * @returns Resolves when the stream has ended.
   */
  protected endCall(farewell?: () => Promise<void>): Promise<void> {
    this.#closing ??= this.#ending.drain(CLOSE_TIMEOUT_MS, farewell);
    return this.#closing;
  }

  /**
   * Takes the recognition options of the oldest successful {@link ConversationApi.configure}
   * whose `session_created` has not been taken yet. Call it once per `session_created` event, in
   * order. Vox answers each configuration with one such event.
   *
   * @returns The options, or {@link NO_RECOGNITION} when no configuration is waiting.
   */
  nextSessionRecognition(): RecognitionOptions {
    return this.#expectedSessions.shift() ?? NO_RECOGNITION;
  }

  /**
   * Applies session settings.
   *
   * @param config - The settings; omitted fields keep Vox's defaults.
   * @throws {RangeError} When `config.sampleRate` is not 0 or an integer from 8000 to 48000.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the command.
   */
  async configure(config: SessionConfig): Promise<void> {
    const recognition: RecognitionOptions = {
      includeWordTimestamps: config.includeWordTimestamps ?? false,
      speechContext: config.speechContext ?? false,
    };
    this.#expectedSessions.push(recognition);
    try {
      await this.send({ type: "configure", config });
    } catch (failure) {
      this.#expectedSessions.splice(this.#expectedSessions.indexOf(recognition), 1);
      throw failure;
    }
  }

  /**
   * Starts an assistant response without waiting for Vox's answer.
   *
   * @param start - The response to start.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the command.
   */
  startResponse(start: ResponseStart): Promise<void> {
    return this.send({ type: "start_response", start });
  }

  /**
   * Appends assistant text to the active response.
   *
   * @param text - The text to speak.
   * @param generationId - The generation the text belongs to; omitted targets the active one.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the command.
   */
  appendText(text: string, generationId?: string): Promise<void> {
    return this.send({ type: "append_text", text, generationId });
  }

  /**
   * Marks the response text complete.
   *
   * @param generationId - The generation to commit; omitted targets the active one.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the command.
   */
  commit(generationId?: string): Promise<void> {
    return this.send({ type: "commit", generationId });
  }

  /**
   * Cancels a response.
   *
   * @param generationId - The generation to cancel; omitted targets the active one.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the command.
   */
  cancel(generationId?: string): Promise<void> {
    return this.send({ type: "cancel", generationId });
  }

  /**
   * Starts a response and waits for Vox to accept or reject it.
   *
   * Resolves on the `response_created` or `error` event carrying the same
   * generation ID. A rejection is returned as a value, not thrown.
   *
   * @param start - The response to start; a UUID v4 generation ID is made when none is given.
   * @param options - `timeoutMs`: how long to wait for the answer (default 10000).
   * @returns Accepted with the response ID and effective output, or Rejected with Vox's error.
   * @throws {VoxError} `timeout` ("response start", carrying `generationId` so the caller can
   *   cancel it) when neither event arrives in time; `closed` when the call ends first.
   * @throws {TypeError} When `start.generationId` is the empty string.
   */
  async startResponseAndWait(
    start: ResponseStart,
    options: WaitOptions = {},
  ): Promise<ResponseStartOutcome> {
    if (start.generationId === "") throw new TypeError("generationId must not be empty");
    const generationId = start.generationId ?? randomUUID();
    const wait = awaitEvent(this.conversationEvents(), (event) => outcomeFor(generationId, event), {
      timeoutMs: options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS,
      what: "response start",
      generationId,
    });
    const written = this.startResponse({ ...start, generationId });
    const answered = wait.outcome();
    try {
      await Promise.race([written, answered]);
    } catch (failure) {
      wait.dispose();
      throw failure;
    }
    return answered;
  }

  /**
   * Atomically replaces the active response with a new one, then waits as
   * {@link ConversationApi.startResponseAndWait} does.
   *
   * @param oldGeneration - The exact active generation to supersede.
   * @param start - The replacement response.
   * @param options - As {@link ConversationApi.startResponseAndWait}.
   * @returns Accepted or Rejected.
   * @throws {VoxError} `timeout` or `closed`, as {@link ConversationApi.startResponseAndWait}.
   */
  supersedeResponseAndWait(
    oldGeneration: string,
    start: ResponseStart,
    options: WaitOptions = {},
  ): Promise<ResponseStartOutcome> {
    return this.startResponseAndWait({ ...start, supersedesGenerationId: oldGeneration }, options);
  }

  /**
   * Speaks a complete text: starts a response, waits for acceptance, sends the
   * text as one delta and commits. A rejection is returned, never thrown.
   *
   * @param text - The text to speak.
   * @param options - Output selection, interruption policy, generation ID and wait timeout.
   * @returns Accepted, after the delta and the commit were sent, or Rejected with Vox's error.
   * @throws {VoxError} `timeout` or `closed`, as {@link ConversationApi.startResponseAndWait}.
   */
  async speakText(text: string, options: SpeakOptions = {}): Promise<ResponseStartOutcome> {
    const { timeoutMs, ...start } = options;
    const outcome = await this.startResponseAndWait(start, { timeoutMs });
    if (outcome.kind === "accepted") {
      await this.appendText(text, outcome.generationId);
      await this.commit(outcome.generationId);
    }
    return outcome;
  }
}
