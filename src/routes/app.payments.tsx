import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient, queryOptions } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loader2, Copy, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  PageHeader,
  SectionCard,
  StatusPill,
  LoadingState,
  EmptyState,
} from "@/components/app/primitives";
import { listPaymentRequests } from "@/lib/payments.functions";
import {
  createRazorpayPaymentLink,
  getPaymentLinkProviderStatus,
} from "@/lib/payment-links.functions";
import {
  getRazorpayIntegrationStatus,
  listOrgBusinessesForRazorpay,
  listRazorpayConnections,
} from "@/lib/razorpay.functions";

/**
 * Payment links: the history of every link (AI booking links and links
 * created here), each marked Test or Live, plus creating one by hand.
 * A created link is only shown to the user here; nothing sends it to the
 * customer. The status column changes only through a verified Razorpay
 * webhook; "Check with Razorpay" shows Razorpay's own view without changing it.
 */

export const Route = createFileRoute("/app/payments")({
  head: () => ({
    meta: [
      { title: "Payments — ClickAI" },
      {
        name: "description",
        content: "Payment links your AI agents and your team have created for customers.",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: PaymentsPage,
});

const paymentsQuery = queryOptions({
  queryKey: ["payment-requests"],
  queryFn: () => listPaymentRequests(),
});

const STATUS_TONE: Record<string, "live" | "ready" | "idle" | "error"> = {
  CREATED: "idle",
  PENDING: "ready",
  CAPTURED: "live",
  FAILED: "error",
  EXPIRED: "idle",
  CANCELLED: "idle",
};

function formatAmount(amountMinorUnits: number, currency: string): string {
  const major = (amountMinorUnits / 100).toFixed(2);
  return `${currency} ${major}`;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" })} · ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
}

function copyLink(url: string) {
  void navigator.clipboard.writeText(url).then(() => toast.success("Link copied."));
}

function PaymentsPage() {
  const { data: paymentRequests, isLoading } = useQuery(paymentsQuery);
  const statusFn = useServerFn(getPaymentLinkProviderStatus);
  const [checking, setChecking] = useState<string | null>(null);

  async function checkWithRazorpay(paymentRequestId: string) {
    setChecking(paymentRequestId);
    try {
      const { providerStatus } = await statusFn({ data: { paymentRequestId } });
      toast.info(`Razorpay reports: ${providerStatus ?? "no link yet"}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't reach Razorpay.");
    } finally {
      setChecking(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeader
          title="Payments"
          description="Payment links from your AI agents and your team. Only a verified Razorpay webhook can mark one as paid."
        />
        <CreatePaymentLinkDialog />
      </div>

      {isLoading ? (
        <LoadingState label="Loading payments" />
      ) : !paymentRequests || paymentRequests.length === 0 ? (
        <EmptyState
          title="No payment links yet"
          description="Links your AI agents request for bookings, and links you create here, show up here."
        />
      ) : (
        <SectionCard title="Recent payment links" description={`${paymentRequests.length} link(s)`}>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[800px] text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Mode</th>
                  <th className="py-2 pr-4 font-medium">Customer / purpose</th>
                  <th className="py-2 pr-4 font-medium">Amount</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 pr-4 font-medium">Provider reference</th>
                  <th className="py-2 pr-4 font-medium">Created</th>
                  <th className="py-2 pr-4 font-medium">Captured / expires</th>
                  <th className="py-2 pr-0 font-medium">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {paymentRequests.map((pr) => (
                  <tr key={pr.id}>
                    <td className="py-2.5 pr-4">
                      <StatusPill tone={pr.mode === "live" ? "live" : "idle"} dot={false}>
                        {pr.mode === "live" ? "Live" : "Test"}
                      </StatusPill>
                    </td>
                    <td className="py-2.5 pr-4">
                      <div className="min-w-0">
                        <p className="truncate font-medium">
                          {pr.bookingCustomerName ?? pr.customerName ?? "Unnamed customer"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {pr.bookingId
                            ? pr.bookingStartAt
                              ? formatDateTime(pr.bookingStartAt)
                              : "No booking time on file"
                            : (pr.description ?? "Payment link")}
                        </p>
                      </div>
                    </td>
                    <td className="py-2.5 pr-4 whitespace-nowrap">
                      {formatAmount(pr.amountMinorUnits, pr.currency)}
                    </td>
                    <td className="py-2.5 pr-4">
                      <StatusPill tone={STATUS_TONE[pr.status] ?? "idle"}>{pr.status}</StatusPill>
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-xs text-muted-foreground">
                      <div className="flex items-center gap-1">
                        {pr.providerReference ?? "—"}
                        {pr.paymentLinkUrl && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6"
                            aria-label="Copy payment link"
                            onClick={() => copyLink(pr.paymentLinkUrl!)}
                          >
                            <Copy className="size-3.5" />
                          </Button>
                        )}
                        {pr.providerReference && pr.status !== "CAPTURED" && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6"
                            aria-label="Check with Razorpay"
                            disabled={checking === pr.id}
                            onClick={() => void checkWithRazorpay(pr.id)}
                          >
                            <RefreshCw
                              className={`size-3.5 ${checking === pr.id ? "animate-spin" : ""}`}
                            />
                          </Button>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 pr-4 whitespace-nowrap text-xs text-muted-foreground">
                      {formatDateTime(pr.createdAt)}
                    </td>
                    <td className="py-2.5 pr-4 whitespace-nowrap text-xs text-muted-foreground">
                      {pr.status === "CAPTURED"
                        ? formatDateTime(pr.capturedAt)
                        : formatDateTime(pr.expiresAt)}
                    </td>
                    <td className="py-2.5 pr-0 max-w-[240px] truncate text-xs text-muted-foreground">
                      {pr.lastError ?? ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}
    </div>
  );
}

function CreatePaymentLinkDialog() {
  const queryClient = useQueryClient();
  const createFn = useServerFn(createRazorpayPaymentLink);
  const { data: businesses } = useQuery({
    queryKey: ["razorpay-businesses"],
    queryFn: () => listOrgBusinessesForRazorpay(),
  });
  const { data: connections } = useQuery({
    queryKey: ["razorpay-connections"],
    queryFn: () => listRazorpayConnections(),
  });
  const { data: integration } = useQuery({
    queryKey: ["razorpay-integration-status"],
    queryFn: () => getRazorpayIntegrationStatus(),
  });

  const [open, setOpen] = useState(false);
  const [businessId, setBusinessId] = useState("");
  const [mode, setMode] = useState<"test" | "live">("test");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [confirmLive, setConfirmLive] = useState(false);
  // One key per form: a double-click or retry returns the same link.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  const business = businessId || businesses?.[0]?.id || "";
  const connected = (m: "test" | "live") =>
    (connections ?? []).some(
      (c) => c.business_id === business && c.mode === m && c.connection_status === "CONNECTED",
    );
  const liveAllowed = integration?.liveLinksEnabled === true && connected("live");
  const amountRupees = Number(amount);
  const canCreate =
    Boolean(business) &&
    connected(mode) &&
    amountRupees >= 1 &&
    description.trim().length > 0 &&
    (mode === "test" || (liveAllowed && confirmLive));

  function reset() {
    setAmount("");
    setDescription("");
    setCustomerName("");
    setConfirmLive(false);
    setMode("test");
    setCreated(null);
    setIdempotencyKey(crypto.randomUUID());
  }

  async function create() {
    setSaving(true);
    try {
      const result = await createFn({
        data: {
          businessId: business,
          mode,
          amountRupees,
          description: description.trim(),
          ...(customerName.trim() ? { customerName: customerName.trim() } : {}),
          idempotencyKey,
          ...(mode === "live" ? { confirmLive } : {}),
        },
      });
      setCreated(result.paymentLinkUrl);
      await queryClient.invalidateQueries({ queryKey: ["payment-requests"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't create the payment link.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button>Create payment link</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create a payment link</DialogTitle>
          <DialogDescription>
            ClickAI creates the link in your Razorpay account and shows it here. It is not sent to
            anyone.
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <div className="space-y-2">
            <p className="text-sm">Link created ({mode === "live" ? "Live" : "Test"}):</p>
            <div className="flex items-center gap-1.5">
              <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 text-xs">
                {created}
              </code>
              <Button
                variant="outline"
                size="icon"
                aria-label="Copy payment link"
                onClick={() => copyLink(created)}
              >
                <Copy className="size-4" />
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {(businesses?.length ?? 0) > 1 && (
              <div className="space-y-1.5">
                <Label htmlFor="pl-business">Business</Label>
                <select
                  id="pl-business"
                  className="h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm"
                  value={business}
                  onChange={(e) => setBusinessId(e.target.value)}
                >
                  {businesses?.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <fieldset className="space-y-1.5">
              <legend className="text-sm font-medium">Mode</legend>
              <div className="flex gap-4 text-sm">
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="pl-mode"
                    checked={mode === "test"}
                    onChange={() => setMode("test")}
                  />
                  Test (no real money)
                </label>
                <label className={`flex items-center gap-1.5 ${liveAllowed ? "" : "opacity-50"}`}>
                  <input
                    type="radio"
                    name="pl-mode"
                    disabled={!liveAllowed}
                    checked={mode === "live"}
                    onChange={() => setMode("live")}
                  />
                  Live
                </label>
              </div>
              {!connected(mode) && (
                <p className="text-xs text-destructive">
                  Connect a {mode} Razorpay account in Integrations first.
                </p>
              )}
              {!liveAllowed && (
                <p className="text-xs text-muted-foreground">
                  {integration?.liveLinksEnabled
                    ? "Live needs a connected live Razorpay account."
                    : "Live payment links are not enabled for this workspace yet."}
                </p>
              )}
            </fieldset>
            <div className="space-y-1.5">
              <Label htmlFor="pl-amount">Amount (₹)</Label>
              <Input
                id="pl-amount"
                type="number"
                inputMode="decimal"
                min={1}
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pl-description">What is it for?</Label>
              <Input
                id="pl-description"
                maxLength={2048}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pl-customer">Customer name (optional)</Label>
              <Input
                id="pl-customer"
                maxLength={200}
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
              />
            </div>
            {mode === "live" && (
              <label className="flex items-start gap-2 text-sm">
                <Checkbox
                  checked={confirmLive}
                  onCheckedChange={(v) => setConfirmLive(v === true)}
                  className="mt-0.5"
                />
                This is a real payment link: the customer will pay real money.
              </label>
            )}
          </div>
        )}
        <DialogFooter>
          {created ? (
            <Button onClick={() => setOpen(false)}>Done</Button>
          ) : (
            <Button onClick={() => void create()} disabled={!canCreate || saving}>
              {saving ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : null}
              Create link
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
