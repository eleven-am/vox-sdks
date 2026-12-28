import { awaitEvent, type EventWaitOptions } from "./await-event.js";
import type { DuplexCall } from "./duplex.js";
import type { VoxError } from "./errors.js";
import { EventStream } from "./event-stream.js";
import type { Method } from "./rpc.js";
import type { Transport } from "./transport.js";

/** How to open a stream whose first server message completes a handshake. */
export interface HandshakeSpec<Outgoing, Incoming, Event, Ready> {
  readonly method: Method<Outgoing, Incoming>;
  /** The message sent first. */
  readonly first: NoInfer<Outgoing>;
  /**
   * Inspects pre-handshake messages: returns the ready value to finish the
   * handshake, undefined to keep waiting, or throws a VoxError to refuse.
   */
  readonly accept: (message: Incoming) => Ready | undefined;
  /** Decodes every message after the handshake; may throw a VoxError. */
  readonly decode: (message: Incoming) => Event;
  readonly wait: EventWaitOptions;
}

/** An opened stream past its handshake. */
export interface OpenedStream<Outgoing, Incoming, Event, Ready> {
  readonly call: DuplexCall<Outgoing, Incoming>;
  readonly events: EventStream<Event>;
  readonly ready: Ready;
}

/**
 * Opens a duplex call, sends its first message and waits for the handshake.
 *
 * Messages after the handshake are decoded into `events`. A decode failure
 * ends `events` with that failure and cancels the call. If the handshake
 * fails, the call is cancelled and the failure is thrown.
 *
 * @param transport - The Vox channel.
 * @param spec - The method, first message, handshake and decoder.
 * @returns The call, its event stream and the ready value.
 * @throws {VoxError} Any open or handshake failure, including `timeout` and `closed`.
 */
export async function openWithHandshake<Outgoing, Incoming, Event, Ready>(
  transport: Transport,
  spec: HandshakeSpec<Outgoing, Incoming, Event, Ready>,
): Promise<OpenedStream<Outgoing, Incoming, Event, Ready>> {
  const events = new EventStream<Event>();
  const handshake = new EventStream<Incoming>();
  let ready = false;
  const live: { call?: DuplexCall<Outgoing, Incoming> } = {};
  const call = await transport.duplex(spec.method, {
    message: (message) => {
      if (!ready) handshake.push(message);
      else pushDecoded(spec, message, events, live.call);
    },
    end: (failure) => {
      handshake.finish(failure);
      events.finish(failure);
    },
  });
  live.call = call;
  const wait = awaitEvent(
    handshake,
    (message) => {
      const accepted = spec.accept(message);
      ready = accepted !== undefined;
      return accepted;
    },
    spec.wait,
  );
  try {
    await call.write(spec.first);
    return { call, events, ready: await wait.outcome };
  } catch (failure) {
    wait.dispose();
    call.cancel();
    throw failure;
  }
}

function pushDecoded<Outgoing, Incoming, Event, Ready>(
  spec: HandshakeSpec<Outgoing, Incoming, Event, Ready>,
  message: Incoming,
  events: EventStream<Event>,
  call: DuplexCall<Outgoing, Incoming> | undefined,
): void {
  try {
    events.push(spec.decode(message));
  } catch (failure) {
    events.finish(failure as VoxError);
    call?.cancel();
  }
}
