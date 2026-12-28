import { awaitEvent, type EventWaitOptions } from "./await-event.js";
import type { DuplexCall } from "./duplex.js";
import { toVoxError } from "./errors.js";
import { EventStream } from "./event-stream.js";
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
  readonly ready: Ready;
}

interface Delivery<Outgoing, Incoming, Event> {
  readonly decode: (message: Incoming) => Event | undefined;
  readonly events: EventStream<Event>;
  readonly live: { call?: DuplexCall<Outgoing, Incoming> };
}

function deliver<Outgoing, Incoming, Event>(
  delivery: Delivery<Outgoing, Incoming, Event>,
  message: Incoming,
): void {
  let event: Event | undefined;
  try {
    event = delivery.decode(message);
  } catch (failure) {
    delivery.events.finish(toVoxError(failure));
    delivery.live.call?.cancel();
    return;
  }
  if (event !== undefined) delivery.events.push(event);
}

/**
 * Opens a duplex call, sends its first message and waits for the handshake.
 * This is the one way every duplex stream opens.
 *
 * Every message is decoded into `events`, handshake messages too. A malformed
 * message ends `events` with a `protocol` failure and cancels the call. If the
 * handshake fails, the call is cancelled and the failure is thrown. When more
 * than 4,096 events wait unconsumed, the call is cancelled and `events` ends
 * with `closed`.
 *
 * @param transport - The Vox channel.
 * @param spec - The method, first message, handshake and decoder.
 * @returns The call, its event stream and the ready value.
 * @throws {VoxError} Any open or handshake failure, including `timeout`, `closed` and `rejected`.
 */
export async function openWithHandshake<Outgoing, Incoming, Event, Ready>(
  transport: Transport,
  spec: HandshakeSpec<Outgoing, Incoming, Event, Ready>,
): Promise<OpenedStream<Outgoing, Incoming, Event, Ready>> {
  const live: { call?: DuplexCall<Outgoing, Incoming> } = {};
  const events = new EventStream<Event>(() => live.call?.cancel());
  const handshake = new EventStream<Incoming>();
  const delivery = { decode: spec.decode, events, live };
  let ready: Ready | undefined;
  live.call = await transport.duplex(spec.method, {
    message: (message) => {
      if (ready === undefined) handshake.push(message);
      deliver(delivery, message);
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
    await live.call.write(spec.first);
    return { call: live.call, events, ready: await wait.outcome() };
  } catch (failure) {
    wait.dispose();
    live.call.cancel();
    throw failure;
  }
}
