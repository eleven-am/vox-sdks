import type { VoxError } from "./errors.js";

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
 * synchronous observers. Events are buffered until consumed.
 */
export class EventStream<Event> implements AsyncIterable<Event>, Observable<Event> {
  readonly #buffer: Event[] = [];
  readonly #observers = new Set<EventObserver<Event>>();
  #pendingRead: PendingRead<Event> | undefined;
  #finished = false;
  #failure: VoxError | undefined;
  #iterated = false;

  /**
   * Appends an event and notifies observers. Ignored after the stream finished.
   *
   * @param event - The event to deliver.
   */
  push(event: Event): void {
    if (this.#finished) return;
    for (const observer of [...this.#observers]) observer.event(event);
    const read = this.#pendingRead;
    if (read === undefined) {
      this.#buffer.push(event);
      return;
    }
    this.#pendingRead = undefined;
    read.resolve({ value: event, done: false });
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
    for (const observer of [...this.#observers]) observer.end(failure);
    this.#observers.clear();
    const read = this.#pendingRead;
    if (read === undefined) return;
    this.#pendingRead = undefined;
    if (failure) read.reject(failure);
    else read.resolve({ value: undefined, done: true });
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
      observer.end(this.#failure);
      return () => undefined;
    }
    this.#observers.add(observer);
    return () => this.#observers.delete(observer);
  }

  /**
   * Starts the single consuming iteration.
   *
   * @returns An iterator over the buffered and future events.
   * @throws {Error} When the stream was already iterated.
   */
  [Symbol.asyncIterator](): AsyncIterator<Event> {
    if (this.#iterated) throw new Error("an event stream can be iterated only once");
    this.#iterated = true;
    return { next: () => this.#next() };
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
      this.#pendingRead = { resolve, reject };
    });
  }
}
