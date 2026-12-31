import type { TestContext } from "node:test";

/**
 * Mocks `Date` and `setTimeout` for a test that also uses fetch. fetch arms a
 * real timer per open connection, and the mocked `clearTimeout` ignores real
 * timers: they would fire once the connection is gone and crash the process.
 * `t.mock.timers.reset()`, or the end of the test, restores all of it.
 */
export function mockClock(t: TestContext) {
  const clearReal = globalThis.clearTimeout;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const clearMocked = globalThis.clearTimeout;
  globalThis.clearTimeout = (timer) => {
    clearMocked(timer);
    clearReal(timer);
  };
}
