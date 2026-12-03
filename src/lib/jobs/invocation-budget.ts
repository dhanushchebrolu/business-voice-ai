/**
 * Cloudflare caps the outgoing requests ("subrequests") of ONE Worker invocation: 50 on the
 * Free plan. Every Supabase query and every Sarvam call is one. Past the cap every further
 * fetch fails at once, so a provisioning attempt cut off there cannot even record its failure
 * and stays "running" until the stale window (seen live 2026-12-03 on the VAA-000005 job).
 *
 * The scheduled entry point counts this invocation's fetches; work that needs N more requests
 * starts only when N are left. Requests from other invocations sharing the isolate are counted
 * too, which only makes the check stricter.
 */

const counted = Symbol.for("clickai.subrequestCounter");
type Counting = typeof fetch & { [counted]?: true };
let total = 0;

/** Wraps the global fetch once (idempotent) so every request is counted. */
export function installSubrequestCounter(): void {
  const current = globalThis.fetch as Counting;
  if (current[counted]) return;
  const wrapped = ((...args: Parameters<typeof fetch>) => {
    total++;
    return current(...args);
  }) as Counting;
  wrapped[counted] = true;
  globalThis.fetch = wrapped;
}

/** The plan's per-invocation cap (SUBREQUEST_LIMIT; Free plan: 50). */
export function subrequestLimit(): number {
  const n = Number(process.env["SUBREQUEST_LIMIT"]);
  return Number.isFinite(n) && n > 0 ? n : 50;
}

export interface SubrequestBudget {
  left: () => number;
}

/** A budget for one invocation, starting now. */
export function startSubrequestBudget(limit = subrequestLimit()): SubrequestBudget {
  const start = total;
  return { left: () => limit - (total - start) };
}
