/** Cancelling a task that is waiting or running. The abort reason is what the task rejects with. */

export class CancelledError extends Error {
  constructor(message = 'cancelled') {
    super(message);
    this.name = 'CancelledError';
  }
}

/** Nobody has cancelled the task: this process ends. A video that has been paid for can be fetched by the next one. */
export class ProcessEnds extends CancelledError {
  constructor() {
    super('this process ends');
  }
}

/** Reject as soon as the signal aborts. The work itself is not stopped: its page is closed by the caller. */
export async function cancellable<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work();
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
