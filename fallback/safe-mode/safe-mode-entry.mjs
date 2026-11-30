// S1 Worker entry. scripts/ops/build-fallback.mjs copies it next to the built application
// (.output/server/), where "./index.mjs" is the release build.
// The guard import must stay first.
import { guard } from "./safe-mode-guard.mjs";
import app from "./index.mjs";
import { createSafeWorker, RefusingDurableObject } from "./safe-mode-policy.mjs";

// Same class names as the release: the bindings and migrations require them.
export class CallSessionDurableObject extends RefusingDurableObject {}
export class VobizCallSessionDurableObject extends RefusingDurableObject {}

export default createSafeWorker(app, guard);
