import type { Observable, Unsubscribe } from "./event-stream.js";
import { closedError, timeoutError } from "./errors.js";

/** A pending wait for one qualifying event. */
export interface EventWait<Outcome> {
  /** Settles with the first accepted outcome, or rejects on timeout, failure or end. */
  readonly outcome: Promise<Outcome>;
  /** Stops waiting without settling the outcome. */
  dispose(): void;
}

/** How long to wait and what to call the wait in a timeout error. */
export interface EventWaitOptions {
  readonly timeoutMs: number;
  readonly what: string;
}

/**
 * Waits for the first event that `accept` turns into an outcome.
 *
 * Register the wait before sending the command that provokes the event, so the
 * event cannot be missed. `accept` returns undefined to keep waiting and may
 * throw a VoxError to fail the wait.
 *
 * @param source - The event source to observe.
 * @param accept - Maps an event to an outcome, or undefined to ignore it.
 * @param options - The timeout and its description.
 * @returns The wait.
 */
export function awaitEvent<Event, Outcome>(
  source: Observable<Event>,
  accept: (event: Event) => Outcome | undefined,
  options: EventWaitOptions,
): EventWait<Outcome> {
  let stop: Unsubscribe | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = (): void => {
    clearTimeout(timer);
    stop?.();
  };
  const outcome = new Promise<Outcome>((resolve, reject) => {
    timer = setTimeout(() => {
      release();
      reject(timeoutError(options.what));
    }, options.timeoutMs);
    stop = source.observe({
      event(event) {
        try {
          const accepted = accept(event);
          if (accepted === undefined) return;
          release();
          resolve(accepted);
        } catch (failure) {
          release();
          reject(failure);
        }
      },
      end(failure) {
        release();
        reject(failure ?? closedError());
      },
    });
  });
  return { outcome, dispose: release };
}
