import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { workspaceQuery, leadsQuery } from "@/lib/workspace";
import { supabase } from "@/integrations/supabase/client";
import { getBusinessType } from "@/lib/business-types";
import { handoffSummary } from "@/lib/handoff-summary";
import {
  PageHeader,
  EmptyState,
  LoadingState,
  SectionCard,
  StatusPill,
} from "@/components/app/primitives";
import { ServiceLocked } from "@/components/app/ServiceLocked";
import { featureLocksQuery } from "@/lib/access";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// do_not_contact: set by ClickAI when the caller opted out; shown so staff can see it.
const STATUSES = ["new", "contacted", "qualified", "won", "lost", "do_not_contact"];

export const Route = createFileRoute("/app/leads")({
  head: () => ({
    meta: [
      { title: "Leads — ClickAI" },
      {
        name: "description",
        content: "Contacts your AI receptionist captured from inbound calls.",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: LeadsPage,
});

function LeadsPage() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const { data: ws } = useQuery(workspaceQuery(user?.id));
  const { data: leads, isLoading } = useQuery(leadsQuery(ws?.organization?.id));
  const { data: locks } = useQuery(featureLocksQuery(ws?.organization?.id));
  const phoneLocked = locks?.["phone"] === true;
  const lifecycle = ws?.organization?.lifecycle_status ?? "not_provisioned";
  const type = getBusinessType(ws?.business?.business_type);

  async function updateStatus(lead: { id: string; status: string }, status: string) {
    // A do-not-contact entry is cleared only by the audited reversal: the database refuses
    // anyone but an owner or admin giving a reason, and every other change to its status.
    if (lead.status === "do_not_contact" && status !== lead.status) {
      const reason = window.prompt(
        "This person asked not to be contacted. Why should they be removed from the do-not-contact list? (owners and admins only)",
      );
      if (reason === null) return;
      // reverse_lead_opt_out (migration 20261209100000) is not in the generated types yet.
      const rpc = supabase.rpc.bind(supabase) as unknown as (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{ error: { message: string } | null }>;
      const { error } = await rpc("reverse_lead_opt_out", {
        p_lead_id: lead.id,
        p_organization_id: ws?.organization?.id,
        p_reason: reason,
      });
      if (error) {
        toast.error(error.message);
        return;
      }
    }
    const { error } = await supabase.from("leads").update({ status }).eq("id", lead.id);
    if (error) {
      toast.error("Could not update this contact.");
      return;
    }
    await qc.invalidateQueries({ queryKey: ["leads"] });
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={type.customerLabel}
        description="Contacts captured by the receptionist during calls. Update status as your team follows up."
      />

      {phoneLocked ? <ServiceLocked feature="phone" lifecycle={lifecycle} compact /> : null}

      {isLoading ? (
        <LoadingState label="Loading contacts" />
      ) : leads?.length ? (
        <SectionCard title={`${leads.length} contacts`}>
          <div className="-mx-5 overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="border-b border-border text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                  <th className="px-5 py-2 font-medium">Name</th>
                  <th className="px-3 py-2 font-medium">Contact</th>
                  <th className="px-3 py-2 font-medium">Asked about</th>
                  <th className="px-3 py-2 font-medium">Score</th>
                  <th className="px-3 py-2 font-medium">Captured</th>
                  <th className="px-5 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {leads.map((lead) => (
                  <tr key={lead.id} className="border-b border-border/60">
                    <td className="px-5 py-2.5 font-medium">{lead.name ?? "Unnamed"}</td>
                    <td className="px-3 py-2.5 text-muted-foreground">
                      {lead.phone ?? lead.email ?? "—"}
                    </td>
                    <td className="max-w-[280px] px-3 py-2.5 text-muted-foreground">
                      <div
                        className="line-clamp-2"
                        title={lead.enquiry_question ?? lead.asked_about ?? undefined}
                      >
                        {lead.enquiry_question ?? lead.asked_about ?? "—"}
                      </div>
                      {handoffSummary(lead) ? (
                        <div className="mt-1 text-[11px] font-medium text-foreground">
                          {handoffSummary(lead)}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusPill
                        tone={
                          lead.score === "hot" ? "accent" : lead.score === "warm" ? "ready" : "idle"
                        }
                        dot={false}
                      >
                        {lead.score}
                      </StatusPill>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground tabular">
                      {new Date(lead.created_at).toLocaleDateString()}
                    </td>
                    <td className="px-5 py-2.5">
                      <Select value={lead.status} onValueChange={(v) => updateStatus(lead, v)}>
                        <SelectTrigger className="h-8 w-[130px] text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {STATUSES.map((s) => (
                            <SelectItem key={s} value={s} className="text-xs capitalize">
                              {s.replace(/_/g, " ")}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      ) : (
        <EmptyState
          icon={Users}
          title="No contacts captured yet"
          description="When a caller shares their name, number or what they need, the receptionist records it here automatically."
        />
      )}
    </div>
  );
}
