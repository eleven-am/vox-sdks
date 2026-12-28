import type { Observable, Unsubscribe } from "./event-stream.js";
import { closedError, timeoutError } from "./errors.js";

/** How long an operation waits for Vox's answer. */
export interface WaitOptions {
  /** The longest to wait, in milliseconds. Each operation documents its default. */
  readonly timeoutMs?: number;
}

/** A pending wait for one qualifying event. */
export interface EventWait<Outcome> {
  /**
   * Waits for the wait to settle. The wait settles on its own; nothing is
   * reported as unhandled when this is never called.
   *
   * @returns The first accepted outcome.
   * @throws {VoxError} `timeout`, `closed`, or whatever `accept` threw.
   */
  outcome(): Promise<Outcome>;
  /** Stops waiting. Does nothing to a wait that already settled. */
  dispose(): void;
}

/** How long to wait and what to call the wait in a timeout error. */
export interface EventWaitOptions {
  /** The longest to wait, in milliseconds; omitted waits until the event or the end of the stream. */
  readonly timeoutMs?: number;
  readonly what: string;
  /** The response generation the wait is for, carried on a timeout error. */
  readonly generationId?: string;
}

type Settlement<Outcome> =
  | { readonly ok: true; readonly outcome: Outcome }
  | { readonly ok: false; readonly failure: unknown };

/**
 * Waits for the first event that `accept` turns into an outcome.
 *
 * Register the wait before sending the command that provokes the event, so the
 * event cannot be missed. `accept` returns undefined to keep waiting and may
 * throw a VoxError to fail the wait. The wait records how it settled, so a
 * failure before anyone asks for the result is never an unhandled rejection.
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
  let settlement: Settlement<Outcome> | undefined;
  let deliver: (() => void) | undefined;
  const subscription: { stop?: Unsubscribe } = {};
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(
          () => settle({ ok: false, failure: timeoutError(options.what, options.generationId) }),
          options.timeoutMs,
        );
  const release = (): void => {
    clearTimeout(timer);
    subscription.stop?.();
  };
  const settle = (value: Settlement<Outcome>): void => {
    if (settlement !== undefined) return;
    settlement = value;
    release();
    deliver?.();
  };
  subscription.stop = source.observe({
    event(event) {
      try {
        const accepted = accept(event);
        if (accepted !== undefined) settle({ ok: true, outcome: accepted });
      } catch (failure) {
        settle({ ok: false, failure });
      }
    },
    end(failure) {
      settle({ ok: false, failure: failure ?? closedError() });
    },
  });
  if (settlement !== undefined) release();
  return {
    outcome: () =>
      new Promise<Outcome>((resolve, reject) => {
        deliver = () => {
          if (settlement?.ok) resolve(settlement.outcome);
          else reject(settlement?.failure);
        };
        if (settlement !== undefined) deliver();
      }),
    dispose: release,
  };
}
