// Minimal interval-spaced rate limiter: guarantees at least `minIntervalMs`
// between the *start* of consecutive calls made through `schedule()`. Calls
// queue up and run strictly in order — good enough for a batch pipeline
// that isn't trying to maximize throughput, just stay under a hard external
// rate limit (Liquipedia: 1 req/2s general, start.gg: 80 req/60s).
function createRateLimiter(minIntervalMs) {
  let queue = Promise.resolve();
  let lastRunAt = 0;

  function schedule(fn) {
    const runPromise = queue.then(async () => {
      const wait = Math.max(0, lastRunAt + minIntervalMs - Date.now());
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastRunAt = Date.now();
      return fn();
    });
    // Keep the queue moving even if this particular call throws/rejects —
    // one failed request shouldn't stall every request scheduled after it.
    queue = runPromise.catch(() => {});
    return runPromise;
  }

  return { schedule };
}

// start.gg allows 80 req/60s on average — space calls at 60000/80 = 750ms to
// stay comfortably under that as a steady rate rather than bursting then
// waiting.
function createStartggRateLimiter() {
  return createRateLimiter(Math.ceil(60000 / 80));
}

// Liquipedia: 1 request/2s hard limit.
function createLiquipediaRateLimiter() {
  return createRateLimiter(2000);
}

module.exports = { createRateLimiter, createStartggRateLimiter, createLiquipediaRateLimiter };
