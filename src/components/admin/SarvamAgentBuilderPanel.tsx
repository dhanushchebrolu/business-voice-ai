import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { getOperatorBridgeStatus } from "@/lib/operator-bridge.functions";
import {
  buildSarvamAgent,
  completeSarvamConnection,
  disconnectSarvamConnection,
  getSarvamConnection,
  startSarvamConnection,
} from "@/lib/sarvam-agent-builder.functions";
import { ErrorState, LoadingState, SectionCard, StatusPill } from "@/components/app/primitives";
import { Button } from "@/components/ui/button";

type BuildResult = Awaited<ReturnType<typeof buildSarvamAgent>>;

const STEP_TONE = {
  done: "live",
  skipped: "idle",
  needs_action: "ready",
  failed: "error",
} as const;

/**
 * One button per customer: ClickAI builds the agent in Sarvam itself (clone, voice and
 * languages, prompt, six tools, read-back, commit, verify, register). The one step Sarvam
 * keeps manual, selecting the credential on each tool in its console, is shown as the next
 * action with the exact agent, tools and credential name.
 */
export function SarvamAgentBuilderPanel() {
  const connection = useServerFn(getSarvamConnection);
  const start = useServerFn(startSarvamConnection);
  const complete = useServerFn(completeSarvamConnection);
  const disconnect = useServerFn(disconnectSarvamConnection);
  const build = useServerFn(buildSarvamAgent);
  const orders = useServerFn(getOperatorBridgeStatus);
  const queryClient = useQueryClient();
  const conn = useQuery({ queryKey: ["sarvam-connection"], queryFn: () => connection() });
  const work = useQuery({
    queryKey: ["operator-bridge"],
    queryFn: () => orders(),
    refetchInterval: 30_000,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, BuildResult>>({});

  // Back from Sarvam's sign-in: the callback put code and state in the fragment.
  useEffect(() => {
    const h = new URLSearchParams(window.location.hash.slice(1));
    const code = h.get("sarvam_code");
    const state = h.get("sarvam_state");
    if (!code && !h.get("sarvam")) return;
    history.replaceState(null, "", window.location.pathname + window.location.search);
    if (!code || !state) return void toast.error("Sarvam sign-in was cancelled.");
    complete({ data: { code, state } }).then(
      () => {
        toast.success("Sarvam connected");
        void queryClient.invalidateQueries({ queryKey: ["sarvam-connection"] });
      },
      (e) => toast.error(e instanceof Error ? e.message : "Sarvam sign-in failed"),
    );
  }, [complete, queryClient]);

  const run = async (runId: string) => {
    setBusy(runId);
    try {
      const r = await build({
        data: { runId, reason: "Manual retry of the agent build from the Provisioning page" },
      });
      setResults((x) => ({ ...x, [runId]: r }));
      void queryClient.invalidateQueries({ queryKey: ["operator-bridge"] });
      void queryClient.invalidateQueries({ queryKey: ["admin-provisioning-queue"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Build failed");
    } finally {
      setBusy(null);
    }
  };

  const inbound = (work.data?.workOrders ?? []).filter((w) => w.agentRole === "inbound");
  const c = conn.data;

  return (
    <SectionCard
      title="Sarvam agent builder (runs by itself after payment)"
      description="After a verified setup-fee payment the job starts by itself, and every minute the scheduler builds waiting agents (clone, voice and languages, six tools, read-back, commit, verify, register), then deploys and activates. Keep Sarvam connected here so it can. The buttons below are for recovery or a manual retry only. Sarvam only lets a person select the credential on each tool in its console; that step is shown below when it is due."
    >
      {conn.isLoading || work.isLoading ? (
        <LoadingState label="Loading agent builder" />
      ) : conn.error || work.error ? (
        <ErrorState
          message={
            (conn.error ?? work.error) instanceof Error
              ? (conn.error ?? work.error)!.message
              : "Could not load"
          }
          onRetry={() => void Promise.all([conn.refetch(), work.refetch()])}
        />
      ) : (
        <div className="space-y-3 text-sm" data-testid="sarvam-agent-builder">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={c?.connected ? "live" : "error"}>
              {c?.connected
                ? `Sarvam connected${c.canRefresh ? " (renews itself)" : c.expiresAt ? ` until ${new Date(c.expiresAt).toLocaleString()}` : ""}`
                : "Sarvam not connected"}
            </StatusPill>
            <Button
              size="sm"
              variant={c?.connected ? "outline" : "default"}
              onClick={() =>
                start().then(
                  (r) => window.location.assign(r.authorizeUrl),
                  (e) =>
                    toast.error(e instanceof Error ? e.message : "Could not start the sign-in"),
                )
              }
            >
              {c?.connected ? "Reconnect Sarvam" : "Connect Sarvam"}
            </Button>
            {c?.connected ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => disconnect().then(() => conn.refetch())}
              >
                Disconnect
              </Button>
            ) : null}
          </div>
          {c?.lastError ? <p className="text-destructive">{c.lastError}</p> : null}
          {inbound.length === 0 ? (
            <p className="text-muted-foreground">No inbound agent is waiting to be built.</p>
          ) : (
            <ul className="space-y-3">
              {inbound.map((w) => {
                const r = results[w.workOrderId];
                return (
                  <li key={w.workOrderId} className="rounded-md border border-border p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{w.customer}</span>
                      <code className="text-xs">{w.agentName}</code>
                      <StatusPill tone={w.stage === "needs_tool_authentication" ? "ready" : "idle"}>
                        {w.stage.replace(/_/g, " ")}
                      </StatusPill>
                      <Button
                        size="sm"
                        className="ml-auto"
                        disabled={!c?.connected || busy !== null}
                        onClick={() => void run(w.workOrderId)}
                      >
                        {busy === w.workOrderId
                          ? "Building…"
                          : w.stage === "needs_tool_authentication"
                            ? "Verify and finish"
                            : "Build agent"}
                      </Button>
                    </div>
                    {r ? (
                      <div className="mt-2 space-y-1" data-testid="build-result">
                        <ol className="space-y-0.5">
                          {r.steps.map((s, i) => (
                            <li key={i} className="flex gap-2">
                              <StatusPill tone={STEP_TONE[s.status]}>
                                {s.status.replace("_", " ")}
                              </StatusPill>
                              <span className="font-medium">{s.key}</span>
                              <span className="text-muted-foreground break-words">{s.detail}</span>
                            </li>
                          ))}
                        </ol>
                        {r.nextAction ? (
                          <p
                            role="alert"
                            className={r.outcome === "failed" ? "text-destructive" : ""}
                          >
                            Next: {r.nextAction}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </SectionCard>
  );
}
