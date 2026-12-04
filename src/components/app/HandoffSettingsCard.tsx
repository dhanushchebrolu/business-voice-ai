import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { SectionCard, StatusPill } from "@/components/app/primitives";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  confirmTestTransfer,
  getHandoffSettings,
  saveHandoffSettings,
  type HandoffSettings,
} from "@/lib/handoff-settings.functions";
import { parseTeamNumber } from "@/lib/handoff-number";

const MODE: Record<HandoffSettings["mode"], { tone: "live" | "ready" | "idle"; label: string }> = {
  transfer: { tone: "live", label: "Callers are transferred" },
  test_callers_only: { tone: "ready", label: "Not verified: test calls only" },
  enquiry_only: { tone: "idle", label: "Enquiries saved, no transfer" },
};

/**
 * Human handoff: when the agent cannot answer, it saves the caller's enquiry and, if they agree
 * and transfer is on with a verified team number, transfers the same call to the team.
 */
export function HandoffSettingsCard({ businessId }: { businessId: string }) {
  const queryClient = useQueryClient();
  const getSettings = useServerFn(getHandoffSettings);
  const save = useServerFn(saveHandoffSettings);
  const confirm = useServerFn(confirmTestTransfer);
  const key = ["handoff-settings", businessId];
  const { data, isLoading, error } = useQuery({
    queryKey: key,
    queryFn: () => getSettings({ data: { businessId } }),
  });
  const [enabled, setEnabled] = useState(false);
  const [number, setNumber] = useState("");
  const [answered, setAnswered] = useState(false);
  const [busy, setBusy] = useState<"save" | "confirm" | null>(null);

  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setNumber(data.number ?? "");
  }, [data]);

  const typed = number.trim() ? parseTeamNumber(number) : null;
  const numberError = typed && !typed.ok ? typed.error : null;
  const changed =
    data && (enabled !== data.enabled || (typed?.ok ? typed.e164 : "") !== (data.number ?? ""));

  async function onSave() {
    setBusy("save");
    try {
      const next = await save({ data: { businessId, enabled, number } });
      queryClient.setQueryData(key, next);
      toast.success(
        next.mode === "transfer"
          ? "Saved. Callers who ask for your team are transferred."
          : next.mode === "test_callers_only"
            ? "Saved. Verify the number with a test call before real callers are transferred."
            : "Saved. Enquiries are saved; no calls are transferred.",
      );
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function onConfirm() {
    setBusy("confirm");
    try {
      const next = await confirm({ data: { businessId, answered: true } });
      queryClient.setQueryData(key, next);
      setAnswered(false);
      toast.success("Number verified. Callers who ask for your team are now transferred.");
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <SectionCard
      title="Human handoff"
      description="When your receptionist can't answer, it saves the question and offers to connect the caller to your team."
      actions={
        data ? <StatusPill tone={MODE[data.mode].tone}>{MODE[data.mode].label}</StatusPill> : null
      }
    >
      {isLoading ? (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Loading" />
      ) : error || !data ? (
        <p className="text-sm text-destructive">Could not load the handoff settings.</p>
      ) : (
        <div className="space-y-4">
          {data.canManage ? null : (
            <p className="text-xs text-muted-foreground">
              Only a workspace owner or admin can change these settings.
            </p>
          )}
          <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2.5">
            <Label htmlFor="handoff-enabled" className="text-sm font-normal">
              Transfer callers who ask for the team
              <span className="block text-xs text-muted-foreground">
                The same call is transferred. Enquiries are always saved first.
              </span>
            </Label>
            <Switch
              id="handoff-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
              disabled={!data.canManage}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="handoff-number" className="text-xs text-muted-foreground">
              Team phone number
            </Label>
            <Input
              id="handoff-number"
              value={number}
              onChange={(e) => setNumber(e.target.value)}
              placeholder="+91 98765 43210"
              inputMode="tel"
              disabled={!data.canManage}
              aria-invalid={Boolean(numberError)}
              aria-describedby="handoff-number-help"
            />
            <p
              id="handoff-number-help"
              className={numberError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
            >
              {numberError ??
                "International format with + and country code. Changes apply from the next call."}
            </p>
          </div>
          <Button
            size="sm"
            onClick={onSave}
            disabled={
              !data.canManage ||
              !changed ||
              Boolean(numberError) ||
              (enabled && !typed?.ok) ||
              busy !== null
            }
          >
            {busy === "save" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
            Save handoff settings
          </Button>

          {data.enabled && data.number && !data.verified ? (
            <div className="space-y-2 rounded-md border border-border bg-surface/60 p-3 text-sm">
              <p className="font-medium">Verify your team number</p>
              <p className="text-xs text-muted-foreground">
                Until it is verified, only your test numbers are transferred
                {data.testCallerCount
                  ? ` (${data.testCallerCount} set up)`
                  : " (none set up yet: ask ClickAI support to add one)"}
                . Call your receptionist from a test number, ask something it can't answer, say yes
                when it offers your team, and answer the call on {data.number}.
              </p>
              {data.pendingTest && data.canManage ? (
                <>
                  <p className="text-xs">
                    Test transfer found at {new Date(data.pendingTest.at).toLocaleString()}.
                  </p>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="handoff-answered"
                      checked={answered}
                      onCheckedChange={(v) => setAnswered(v === true)}
                    />
                    <Label htmlFor="handoff-answered" className="text-xs font-normal">
                      The team phone rang and we answered the transferred call
                    </Label>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={onConfirm}
                    disabled={!answered || busy !== null}
                  >
                    {busy === "confirm" ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    Confirm and verify
                  </Button>
                </>
              ) : data.pendingTest ? null : (
                <p className="text-xs text-muted-foreground">
                  No test transfer in the last 24 hours.
                </p>
              )}
            </div>
          ) : null}
          {data.verified && data.verifiedAt ? (
            <p className="text-xs text-muted-foreground">
              {data.number} verified on {new Date(data.verifiedAt).toLocaleString()}.
            </p>
          ) : null}
        </div>
      )}
    </SectionCard>
  );
}
