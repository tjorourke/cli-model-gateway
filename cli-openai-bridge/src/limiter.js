// Minimal FIFO concurrency limiter with a bounded waiting queue. A queued task whose
// signal aborts is removed from the queue straight away.

export class QueueFullError extends Error {
  constructor() {
    super('queue full');
  }
}

export class Limiter {
  constructor(max, maxQueue = Infinity) {
    this.max = Math.max(1, max);
    this.maxQueue = Math.max(0, maxQueue);
    this.active = 0;
    this.queue = [];
  }

  /** Rejects with QueueFullError when the task cannot start and the queue is full. */
  run(task, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      if (this.active >= this.max && this.queue.length >= this.maxQueue) {
        reject(new QueueFullError());
        return;
      }
      const entry = { task, signal, resolve, reject, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index >= 0) {
            this.queue.splice(index, 1);
            reject(new Error('aborted'));
          }
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.queue.push(entry);
      this.#drain();
    });
  }

  #drain() {
    while (this.active < this.max && this.queue.length > 0) {
      const { task, signal, resolve, reject, onAbort } = this.queue.shift();
      if (onAbort) signal.removeEventListener('abort', onAbort);
      this.active += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          this.active -= 1;
          this.#drain();
        });
    }
  }
}
