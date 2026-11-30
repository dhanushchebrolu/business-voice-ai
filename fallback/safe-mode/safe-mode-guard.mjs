// Installed before the application is loaded (safe-mode-entry.mjs imports this first), so that
// nothing in it can hold an unguarded fetch.
import { createEgressGuard } from "./safe-mode-policy.mjs";

export const guard = createEgressGuard(globalThis.fetch.bind(globalThis));
globalThis.fetch = (input, init) => guard.fetch(input, init);
globalThis.WebSocket = class {
  constructor() {
    throw new TypeError("safe mode: outbound WebSocket refused");
  }
};
