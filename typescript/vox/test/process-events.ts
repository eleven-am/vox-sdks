import nodeProcess from "node:process";

/**
 * Records unhandled promise rejections until the returned function is called.
 *
 * @returns The rejections recorded so far, and a function that stops recording.
 */
export function recordUnhandledRejections(): { readonly seen: unknown[]; stop(): void } {
  const seen: unknown[] = [];
  const record = (failure: unknown): void => void seen.push(failure);
  nodeProcess.on("unhandledRejection", record);
  return { seen, stop: () => void nodeProcess.off("unhandledRejection", record) };
}

/**
 * Records uncaught exceptions instead of letting the test runner fail on them,
 * until the returned function is called.
 *
 * @returns The exceptions recorded so far, and a function that restores the previous listeners.
 */
export function recordUncaughtExceptions(): { readonly seen: unknown[]; stop(): void } {
  const seen: unknown[] = [];
  const saved = nodeProcess.listeners("uncaughtException");
  nodeProcess.removeAllListeners("uncaughtException");
  nodeProcess.on("uncaughtException", (failure) => void seen.push(failure));
  return {
    seen,
    stop: () => {
      nodeProcess.removeAllListeners("uncaughtException");
      for (const listener of saved) nodeProcess.on("uncaughtException", listener);
    },
  };
}
