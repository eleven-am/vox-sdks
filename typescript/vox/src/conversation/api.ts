import { randomUUID } from "node:crypto";
import { awaitEvent } from "../await-event.js";
import { protocolError } from "../errors.js";
import type { Observable } from "../event-stream.js";
import type {
  ConversationCommand,
  ResponseOutputOptions,
  ResponseStart,
  SessionConfig,
} from "./commands.js";
import type { ConversationEvent, ErrorCode, ResponseOutput } from "./events.js";

const DEFAULT_START_TIMEOUT_MS = 10_000;

/** Vox accepted the response start. */
export interface ResponseAccepted {
  readonly kind: "accepted";
  readonly generationId: string;
  readonly responseId: string;
  readonly output?: ResponseOutput;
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

/** Options for {@link ConversationApi.speakText}. */
export interface SpeakOptions {
  readonly generationId?: string;
  readonly allowInterruptions?: boolean;
  readonly output?: ResponseOutputOptions;
  readonly timeoutMs?: number;
}

function outcomeFor(
  generationId: string,
  event: ConversationEvent,
): ResponseStartOutcome | undefined {
  if (event.type === "response_created" && event.generationId === generationId) {
    const accepted = { kind: "accepted", generationId, responseId: event.responseId } as const;
    return event.output === undefined ? accepted : { ...accepted, output: event.output };
  }
  if (event.type === "error" && event.generationId === generationId) {
    const { code, message, recoverable } = event;
    return { kind: "rejected", generationId, code, message, recoverable };
  }
  return undefined;
}

/**
 * The conversation commands and response helpers shared by the PCM call and the
 * WebRTC call. Subclasses supply the transport.
 */
export abstract class ConversationApi {
  /** Sends one command; rejects with `closed` once the call has ended. */
  protected abstract send(command: ConversationCommand): Promise<void>;

  /** The conversation events of this call, for correlating command answers. */
  protected abstract conversationEvents(): Observable<ConversationEvent>;

  /**
   * Applies session settings.
   *
   * @param config - The settings; omitted fields keep Vox's defaults.
   * @throws {VoxError} `closed` when the call has ended.
   * @returns Resolves when the transport has accepted the command.
   */
  configure(config: SessionConfig): Promise<void> {
    return this.send({ type: "configure", config });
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
   * @param timeoutMs - How long to wait for the answer.
   * @returns Accepted with the response ID and effective output, or Rejected with Vox's error.
   * @throws {VoxError} `timeout` ("response start") when neither event arrives in time; `closed` when the call ends first.
   */
  async startResponseAndWait(
    start: ResponseStart,
    timeoutMs: number = DEFAULT_START_TIMEOUT_MS,
  ): Promise<ResponseStartOutcome> {
    const generationId = start.generationId ?? randomUUID();
    const wait = awaitEvent(this.conversationEvents(), (event) => outcomeFor(generationId, event), {
      timeoutMs,
      what: "response start",
    });
    try {
      await this.startResponse({ ...start, generationId });
    } catch (failure) {
      wait.dispose();
      throw failure;
    }
    return wait.outcome;
  }

  /**
   * Atomically replaces the active response with a new one, then waits as
   * {@link startResponseAndWait} does.
   *
   * @param oldGeneration - The exact active generation to supersede.
   * @param start - The replacement response.
   * @param timeoutMs - How long to wait for the answer.
   * @returns Accepted or Rejected.
   * @throws {VoxError} `timeout` or `closed`, as {@link startResponseAndWait}.
   */
  supersedeResponseAndWait(
    oldGeneration: string,
    start: ResponseStart,
    timeoutMs: number = DEFAULT_START_TIMEOUT_MS,
  ): Promise<ResponseStartOutcome> {
    return this.startResponseAndWait(
      { ...start, supersedesGenerationId: oldGeneration },
      timeoutMs,
    );
  }

  /**
   * Speaks a complete text: starts a response, waits for acceptance, sends the
   * text as one delta and commits.
   *
   * @param text - The text to speak.
   * @param options - Output selection, interruption policy, generation ID and wait timeout.
   * @returns The generation ID of the response.
   * @throws {VoxError} `protocol` when Vox rejects the start; `timeout` or `closed` as {@link startResponseAndWait}.
   */
  async speakText(text: string, options: SpeakOptions = {}): Promise<string> {
    const { timeoutMs, ...start } = options;
    const outcome = await this.startResponseAndWait(start, timeoutMs);
    if (outcome.kind === "rejected") {
      const code = typeof outcome.code === "string" ? outcome.code : outcome.code.unknown;
      throw protocolError(`Vox rejected the response (${code}): ${outcome.message}`);
    }
    await this.appendText(text, outcome.generationId);
    await this.commit(outcome.generationId);
    return outcome.generationId;
  }
}
