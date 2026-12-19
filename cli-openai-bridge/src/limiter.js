// Minimal FIFO concurrency limiter. A queued task whose signal aborts is dropped.

export class Limiter {
  constructor(max) {
    this.max = Math.max(1, max);
    this.active = 0;
    this.queue = [];
  }

  run(task, signal) {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, signal, resolve, reject });
      this.#drain();
    });
  }

  #drain() {
    while (this.active < this.max && this.queue.length > 0) {
      const { task, signal, resolve, reject } = this.queue.shift();
      if (signal?.aborted) {
        reject(new Error('aborted'));
        continue;
      }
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
