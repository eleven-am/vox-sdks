import { awaitEvent, type EventWaitOptions } from "./await-event.js";
import type { DuplexCall } from "./duplex.js";
import { toVoxError, type VoxError } from "./errors.js";
import { EventStream, type EventObserver, type Observable } from "./event-stream.js";
import type { Method } from "./rpc.js";
import type { Transport } from "./transport.js";

/** How to open a stream whose first server messages complete a handshake. */
export interface HandshakeSpec<Outgoing, Incoming, Event, Ready> {
  readonly method: Method<Outgoing, Incoming>;
  /** The message sent first. */
  readonly first: NoInfer<Outgoing>;
  /**
   * Inspects messages until the handshake completes: returns the ready value to
   * finish it, undefined to keep waiting, or throws a VoxError to refuse.
   */
  readonly accept: (message: Incoming) => Ready | undefined;
  /**
   * Decodes every message, handshake messages included, into an event.
   * Returns undefined for a message that carries no event or that this SDK
   * version does not know, which is skipped. Throws a VoxError for a known
   * message that is malformed, which ends the call.
   */
  readonly decode: (message: Incoming) => Event | undefined;
  readonly wait: EventWaitOptions;
}

/** An opened stream past its handshake. */
export interface OpenedStream<Outgoing, Incoming, Event, Ready> {
  readonly call: DuplexCall<Outgoing, Incoming>;
  readonly events: EventStream<Event>;
  /** What `accept` returned when it completed the handshake. */
  readonly ready: Ready;
}

/** Hands handshake messages to the opener's wait without queueing them. */
class HandshakeSource<Incoming> implements Observable<Incoming> {
  readonly #observers = new Set<EventObserver<Incoming>>();
  #ended: { readonly failure: VoxError | undefined } | undefined;

  push(message: Incoming): void {
    for (const observer of [...this.#observers]) observer.event(message);
  }

  finish(failure: VoxError | undefined): void {
    if (this.#ended !== undefined) return;
    this.#ended = { failure };
    const observers = [...this.#observers];
    this.#observers.clear();
    for (const observer of observers) observer.end(failure);
  }

  observe(observer: EventObserver<Incoming>): () => void {
    if (this.#ended !== undefined) {
      observer.end(this.#ended.failure);
      return () => undefined;
    }
    this.#observers.add(observer);
    return () => this.#observers.delete(observer);
  }
}

/**
 * Opens a duplex call, sends its first message and waits for the handshake.
 * This is the one way every duplex stream opens.
 *
 * Every message is decoded once, handshake messages too, and the event goes to
 * `events`. A malformed message ends both `events` and the handshake with a
 * `protocol` failure and cancels the call, so an opener still waiting fails with
 * `protocol`. If the handshake fails, the call is cancelled and the failure is thrown. When more
 * than 4,096 events wait unconsumed, the call is cancelled and `events` ends
 * with `closed`.
 *
 * @param transport - The Vox channel.
 * @param spec - The method, first message, handshake and decoder.
 * @returns The call, its event stream and what `accept` returned.
 * @throws {VoxError} Any open or handshake failure, including `timeout`, `closed` and `rejected`.
 */
export async function openWithHandshake<Outgoing, Incoming, Event, Ready>(
  transport: Transport,
  spec: HandshakeSpec<Outgoing, Incoming, Event, Ready>,
): Promise<OpenedStream<Outgoing, Incoming, Event, Ready>> {
  const live: { call?: DuplexCall<Outgoing, Incoming> } = {};
  const events = new EventStream<Event>(() => live.call?.cancel());
  const handshake = new HandshakeSource<Incoming>();
  let ready: Ready | undefined;
  live.call = await transport.duplex(spec.method, {
    message: (message) => {
      let event: Event | undefined;
      try {
        event = spec.decode(message);
      } catch (failure) {
        const protocolFailure = toVoxError(failure);
        handshake.finish(protocolFailure);
        events.finish(protocolFailure);
        live.call?.cancel();
        return;
      }
      if (ready === undefined) handshake.push(message);
      if (event !== undefined) events.push(event);
    },
    end: (failure) => {
      handshake.finish(failure);
      events.finish(failure);
    },
  });
  const wait = awaitEvent(
    handshake,
    (message) => {
      ready = spec.accept(message);
      return ready;
    },
    spec.wait,
  );
  try {
    const written = live.call.write(spec.first);
    const answered = wait.outcome();
    await Promise.race([written, answered]);
    return { call: live.call, events, ready: await answered };
  } catch (failure) {
    wait.dispose();
    live.call.cancel();
    throw failure;
  }
}
