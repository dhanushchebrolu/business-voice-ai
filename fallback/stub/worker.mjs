// S0, the last-resort fallback (docs/production-deployment-runbook.md, step 15). Answers 503 to
// everything and does nothing else: no application code, database, provider or background work.
const refuse = () =>
  new Response("ClickAI is temporarily unavailable.", {
    status: 503,
    headers: { "retry-after": "120", "cache-control": "no-store", "x-clickai-mode": "stub" },
  });

// The Worker's Durable Object bindings and migrations require both class names to exist.
class Refusing {
  fetch() {
    return refuse();
  }
  alarm() {}
}
export class CallSessionDurableObject extends Refusing {}
export class VobizCallSessionDurableObject extends Refusing {}

export default {
  fetch: refuse,
  // The Worker's cron trigger still fires; it does nothing.
  scheduled() {},
};
