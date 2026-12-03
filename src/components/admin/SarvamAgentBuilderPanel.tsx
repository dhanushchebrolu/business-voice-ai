import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { getOperatorBridgeStatus } from "@/lib/operator-bridge.functions";
import {
  buildSarvamAgent,
  completeSarvamConnection,
  getLatestAgentBuilds,
  disconnectSarvamConnection,
  getSarvamConnection,
  startSarvamConnection,
} from "@/lib/sarvam-agent-builder.functions";
import { ErrorState, LoadingState, SectionCard, StatusPill } from "@/components/app/primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { sarvamReturnParams } from "@/lib/sarvam-return-address";

type BuildResult = Awaited<ReturnType<typeof buildSarvamAgent>>;

const CREDENTIAL_LABEL = {
  ok: ["live", "credential selected"],
  missing: ["ready", "no credential yet"],
  other_secret: ["error", "another credential: change it"],
} as const;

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
  const latestBuilds = useServerFn(getLatestAgentBuilds);
  const inbound = (work.data?.workOrders ?? []).filter((w) => w.agentRole === "inbound");
  const runIds = inbound.map((w) => w.workOrderId);
  // What the scheduler last found for each job, so the console step shows without a press.
  const latest = useQuery({
    queryKey: ["agent-builds", runIds],
    queryFn: () => latestBuilds({ data: { runIds } }),
    enabled: runIds.length > 0,
    refetchInterval: 30_000,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [pasteBack, setPasteBack] = useState(false);
  const [returned, setReturned] = useState("");
  const finish = () => {
    const r = sarvamReturnParams(returned);
    if ("error" in r) return void toast.error(r.error);
    complete({ data: r }).then(
      () => {
        setPasteBack(false);
        setReturned("");
        toast.success("Sarvam connected");
        void queryClient.invalidateQueries({ queryKey: ["sarvam-connection"] });
      },
      (e) => toast.error(e instanceof Error ? e.message : "Sarvam sign-in failed"),
    );
  };
  const [results, setResults] = useState<Record<string, BuildResult & { at: string }>>({});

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
      setResults((x) => ({ ...x, [runId]: { ...r, at: new Date().toISOString() } }));
      void queryClient.invalidateQueries({ queryKey: ["agent-builds"] });
      void queryClient.invalidateQueries({ queryKey: ["operator-bridge"] });
      void queryClient.invalidateQueries({ queryKey: ["admin-provisioning-queue"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Build failed");
    } finally {
      setBusy(null);
    }
  };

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
                  (r) => {
                    if (!r.pasteBack) return window.location.assign(r.authorizeUrl);
                    window.open(r.authorizeUrl, "_blank", "noopener");
                    setPasteBack(true);
                  },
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
          {pasteBack ? (
            <div className="space-y-2 rounded-md border p-3" data-testid="sarvam-paste-back">
              <p>
                Approve ClickAI in the Sarvam tab that just opened. Sarvam then sends that tab to a
                page on this computer that does not load. Copy the whole address from its address
                bar, paste it here and press "Finish connecting". The code in it works once and only
                with this server.
              </p>
              <div className="flex flex-wrap gap-2">
                <Input
                  className="min-w-64 flex-1"
                  value={returned}
                  onChange={(e) => setReturned(e.target.value)}
                  placeholder="http://127.0.0.1:47291/clickai-sarvam-callback?code=…"
                  aria-label="Address after approving in Sarvam"
                />
                <Button size="sm" onClick={finish} disabled={!returned.trim()}>
                  Finish connecting
                </Button>
              </div>
            </div>
          ) : null}
          {c?.lastError ? <p className="text-destructive">{c.lastError}</p> : null}
          {inbound.length === 0 ? (
            <p className="text-muted-foreground">No inbound agent is waiting to be built.</p>
          ) : (
            <ul className="space-y-3">
              {inbound.map((w) => {
                const r = results[w.workOrderId] ?? latest.data?.[w.workOrderId];
                const cs = r?.outcome === "waiting_for_console_credentials" ? r.consoleStep : null;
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
                            ? "Credentials selected: verify now"
                            : "Build agent"}
                      </Button>
                    </div>
                    {cs ? (
                      <div
                        className="mt-2 space-y-2 rounded-md bg-muted/40 p-2"
                        data-testid="console-step"
                      >
                        <p className="font-medium">
                          One manual step in the Sarvam console (Sarvam allows no other way):
                        </p>
                        <ol className="list-decimal space-y-1 pl-5">
                          <li>
                            Open agent <code className="text-xs">{cs.agentId}</code>.
                          </li>
                          <li>
                            On each tool below, select the credential{" "}
                            <code className="text-xs">{cs.credentialName}</code> and save. Do not
                            commit the agent: ClickAI commits it after checking.
                          </li>
                          <li>
                            Press “Credentials selected: verify now”. ClickAI checks all six tools
                            and continues this job by itself (it also re-checks every 5 minutes).
                          </li>
                        </ol>
                        <ul
                          className="grid gap-1 sm:grid-cols-2"
                          aria-label="Tools needing the credential"
                        >
                          {cs.tools.map((t) => (
                            <li key={t.name} className="flex items-center gap-2">
                              <code className="text-xs">{t.name}</code>
                              <StatusPill tone={CREDENTIAL_LABEL[t.credential][0]}>
                                {CREDENTIAL_LABEL[t.credential][1]}
                              </StatusPill>
                            </li>
                          ))}
                        </ul>
                        <p className="text-xs text-muted-foreground">
                          Last checked {new Date(r!.at).toLocaleString()}.
                        </p>
                      </div>
                    ) : null}
                    {r && !cs ? (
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
