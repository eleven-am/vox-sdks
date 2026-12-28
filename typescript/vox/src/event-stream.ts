import { closedError, type VoxError } from "./errors.js";

/** The most undelivered events a stream holds; the next one stalls the stream. */
export const EVENT_BACKLOG_LIMIT = 4096;

/** Stops an observation. */
export type Unsubscribe = () => void;

/** Receives every event of a stream, in order, and its end. */
export interface EventObserver<Event> {
  /** Called synchronously for each event as it arrives. */
  event(event: Event): void;
  /** Called once when the stream ends, with the failure that ended it, if any. */
  end(failure: VoxError | undefined): void;
}

/** Anything whose events can be observed without consuming them. */
export interface Observable<Event> {
  /**
   * Registers an observer.
   *
   * @param observer - The receiver.
   * @returns A function that stops the observation.
   */
  observe(observer: EventObserver<Event>): Unsubscribe;
}

interface PendingRead<Event> {
  resolve(value: IteratorResult<Event>): void;
  reject(reason: unknown): void;
}

/**
 * An ordered event stream with one consuming iterator and any number of
 * synchronous observers. Events are buffered until consumed. Up to
 * {@link EVENT_BACKLOG_LIMIT} events may wait; an event arriving beyond that is
 * refused and the stream ends with a `closed` failure and calls its stall
 * handler. Concurrent reads are served in order.
 */
export class EventStream<Event> implements AsyncIterable<Event>, Observable<Event> {
  readonly #buffer: Event[] = [];
  readonly #observers = new Set<EventObserver<Event>>();
  readonly #pendingReads: PendingRead<Event>[] = [];
  #finished = false;
  #failure: VoxError | undefined;
  #iterated = false;
  readonly #onStall: () => void;

  /**
   * Creates an empty stream.
   *
   * @param onStall - Called once when the backlog limit is reached, after the stream has finished.
   */
  constructor(onStall: () => void = () => undefined) {
    this.#onStall = onStall;
  }

  /**
   * Appends an event and notifies observers. Ignored after the stream finished.
   * An observer that throws does not affect the stream: its exception is
   * rethrown outside the delivery, as an uncaught exception.
   *
   * @param event - The event to deliver.
   */
  push(event: Event): void {
    if (this.#finished) return;
    for (const observer of [...this.#observers]) this.#isolate(() => observer.event(event));
    const read = this.#pendingReads.shift();
    if (read !== undefined) {
      read.resolve({ value: event, done: false });
      return;
    }
    if (this.#buffer.length >= EVENT_BACKLOG_LIMIT) {
      this.#stall();
      return;
    }
    this.#buffer.push(event);
  }

  /**
   * Ends the stream. Buffered events are still delivered; then iteration ends,
   * or rejects with the failure.
   *
   * @param failure - What ended the stream abnormally, or undefined for a clean end.
   */
  finish(failure: VoxError | undefined): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#failure = failure;
    const observers = [...this.#observers];
    this.#observers.clear();
    for (const observer of observers) this.#isolate(() => observer.end(failure));
    for (const read of this.#pendingReads.splice(0)) {
      if (failure) read.reject(failure);
      else read.resolve({ value: undefined, done: true });
    }
  }

  /**
   * Observes events without consuming them. An observer registered after the
   * stream finished is told of the end at once.
   *
   * @param observer - The receiver.
   * @returns A function that stops the observation.
   */
  observe(observer: EventObserver<Event>): Unsubscribe {
    if (this.#finished) {
      this.#isolate(() => observer.end(this.#failure));
      return () => undefined;
    }
    this.#observers.add(observer);
    return () => this.#observers.delete(observer);
  }

  /**
   * Starts the single consuming iteration.
   *
   * @returns An iterator over the buffered and future events.
   * @throws {TypeError} When the stream was already iterated.
   */
  [Symbol.asyncIterator](): AsyncIterator<Event> {
    if (this.#iterated) throw new TypeError("an event stream can be iterated only once");
    this.#iterated = true;
    return { next: () => this.#next() };
  }

  #isolate(notification: () => void): void {
    try {
      notification();
    } catch (failure) {
      queueMicrotask(() => {
        throw failure;
      });
    }
  }

  #stall(): void {
    this.finish(closedError("event consumer stalled"));
    this.#onStall();
  }

  #next(): Promise<IteratorResult<Event>> {
    const buffered = this.#buffer.shift();
    if (buffered !== undefined) return Promise.resolve({ value: buffered, done: false });
    if (this.#finished) {
      return this.#failure
        ? Promise.reject(this.#failure)
        : Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      this.#pendingReads.push({ resolve, reject });
    });
  }
}
