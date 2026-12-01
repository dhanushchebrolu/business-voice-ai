import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loader2, Wallet, AlertTriangle, Copy, Bot } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";
import { StatusPill } from "@/components/app/primitives";
import { connectRazorpayWithApiKey, setRazorpayAgentConnection } from "@/lib/razorpay.functions";

/**
 * Razorpay for one business: a Test and a Live connection, side by side and
 * fully independent (own keys, webhook secret and status). A connection is
 * made with the merchant's own API keys, or with Razorpay OAuth for each
 * mode whose OAuth client this deployment has configured. The business also
 * picks which connection, if any, its AI agents create payment links on.
 *
 * OAuth start/reconnect, verify and disconnect stay owned by the parent route
 * (app.integrations.tsx); the API-key and agent-connection actions live here.
 */

export type RazorpayMode = "test" | "live";

export interface RazorpayConnectionSummary {
  id: string;
  business_id: string | null;
  mode: string;
  auth_type: string;
  key_id: string | null;
  use_for_agents: boolean;
  connection_status: string;
  merchant_status: string | null;
  razorpay_account_id: string | null;
  business_name: string | null;
  display_name: string | null;
  email: string | null;
  phone: string | null;
  connected_at: string | null;
  last_verified_at: string | null;
  disconnected_at: string | null;
  last_error: string | null;
}

/** Events a merchant subscribes the webhook to in their Razorpay dashboard. */
export const RAZORPAY_WEBHOOK_EVENTS = [
  "payment_link.paid",
  "payment_link.partially_paid",
  "payment_link.expired",
  "payment_link.cancelled",
  "payment.failed",
  "refund.processed",
  "refund.failed",
] as const;

export function razorpayWebhookUrl(origin: string, connectionId: string): string {
  return `${origin}/api/public/webhooks/razorpay-payments/${connectionId}`;
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, "");
}

function copy(text: string) {
  void navigator.clipboard.writeText(text).then(() => toast.success("Copied."));
}

export function RazorpayCard({
  businessId,
  businessName,
  oauthModes,
  connections,
  connectingOAuth,
  onConnectOAuth,
  verifyingId,
  onVerify,
  reconnectingId,
  onReconnectOAuth,
  disconnectingId,
  onDisconnect,
}: {
  businessId: string;
  businessName: string;
  /** Which modes this deployment can connect through Razorpay OAuth. API keys need no deployment setup. */
  oauthModes: Record<RazorpayMode, boolean>;
  connections: RazorpayConnectionSummary[];
  connectingOAuth: boolean;
  onConnectOAuth: (mode: RazorpayMode, confirmLive: boolean) => void;
  verifyingId: string | null;
  onVerify: (connectionId: string) => void;
  reconnectingId: string | null;
  onReconnectOAuth: (connectionId: string) => void;
  disconnectingId: string | null;
  onDisconnect: (connectionId: string) => void;
}) {
  const queryClient = useQueryClient();
  const setAgentFn = useServerFn(setRazorpayAgentConnection);
  const [keyDialogMode, setKeyDialogMode] = useState<RazorpayMode | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const byMode = (mode: RazorpayMode) => connections.find((c) => c.mode === mode) ?? null;

  async function setAgentConnection(connectionId: string | null, confirmLive = false) {
    setSavingAgent(true);
    try {
      await setAgentFn({ data: { businessId, connectionId, confirmLive } });
      await queryClient.invalidateQueries({ queryKey: ["razorpay-connections"] });
      toast.success(
        connectionId
          ? "AI agents will use this connection."
          : "AI agents will not create payment links.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't update the AI agent connection.");
    } finally {
      setSavingAgent(false);
    }
  }

  return (
    <div className="panel p-5">
      <div className="flex items-center gap-2.5">
        <span className="grid size-9 place-items-center rounded-lg bg-muted">
          <Wallet className="size-4 text-muted-foreground" />
        </span>
        <div>
          <p className="text-sm font-semibold">Razorpay</p>
          <p className="text-xs text-muted-foreground">{businessName}</p>
        </div>
      </div>
      <p className="mt-3 text-sm text-muted-foreground">
        Collect customer payments into your own Razorpay account. Test and Live are separate
        connections: test keys never touch real money.
      </p>

      <div className="mt-4 space-y-3">
        {(["test", "live"] as const).map((mode) => (
          <ModeRow
            key={mode}
            mode={mode}
            connection={byMode(mode)}
            oauthAvailable={oauthModes[mode]}
            connectingOAuth={connectingOAuth}
            onConnectOAuth={onConnectOAuth}
            onConnectKeys={() => setKeyDialogMode(mode)}
            verifying={verifyingId === byMode(mode)?.id}
            onVerify={onVerify}
            reconnecting={reconnectingId === byMode(mode)?.id}
            onReconnectOAuth={onReconnectOAuth}
            disconnecting={disconnectingId === byMode(mode)?.id}
            onDisconnect={onDisconnect}
            savingAgent={savingAgent}
            onUseForAgents={setAgentConnection}
          />
        ))}
      </div>

      {connections.some((c) => c.use_for_agents) && (
        <Button
          variant="link"
          size="sm"
          className="mt-2 h-auto px-0 text-xs"
          disabled={savingAgent}
          onClick={() => void setAgentConnection(null)}
        >
          Stop AI agents from creating payment links
        </Button>
      )}

      {keyDialogMode && (
        <ApiKeyDialog
          businessId={businessId}
          businessName={businessName}
          mode={keyDialogMode}
          onClose={() => setKeyDialogMode(null)}
        />
      )}
    </div>
  );
}

function ModeRow({
  mode,
  connection,
  oauthAvailable,
  connectingOAuth,
  onConnectOAuth,
  onConnectKeys,
  verifying,
  onVerify,
  reconnecting,
  onReconnectOAuth,
  disconnecting,
  onDisconnect,
  savingAgent,
  onUseForAgents,
}: {
  mode: RazorpayMode;
  connection: RazorpayConnectionSummary | null;
  oauthAvailable: boolean;
  connectingOAuth: boolean;
  onConnectOAuth: (mode: RazorpayMode, confirmLive: boolean) => void;
  onConnectKeys: () => void;
  verifying: boolean;
  onVerify: (connectionId: string) => void;
  reconnecting: boolean;
  onReconnectOAuth: (connectionId: string) => void;
  disconnecting: boolean;
  onDisconnect: (connectionId: string) => void;
  savingAgent: boolean;
  onUseForAgents: (connectionId: string, confirmLive?: boolean) => Promise<void>;
}) {
  const status = connection?.connection_status ?? "DISCONNECTED";
  const connected = status === "CONNECTED";
  const isKeys = connection?.auth_type === "api_key";
  const label = mode === "live" ? "Live" : "Test";

  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <StatusPill tone={mode === "live" ? "live" : "idle"} dot={false}>
            {label}
          </StatusPill>
          {connected ? (
            <StatusPill tone="live">Connected</StatusPill>
          ) : status === "REAUTH_REQUIRED" || status === "ERROR" ? (
            <StatusPill tone="error">Needs attention</StatusPill>
          ) : (
            <StatusPill tone="idle">Not connected</StatusPill>
          )}
          {connection?.use_for_agents && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Bot className="size-3.5" /> Used by AI agents
            </span>
          )}
        </div>
        {connection && status !== "DISCONNECTED" && (
          <span className="font-mono text-xs text-muted-foreground">
            {isKeys ? connection.key_id : (connection.razorpay_account_id ?? "OAuth")}
          </span>
        )}
      </div>

      {(status === "REAUTH_REQUIRED" || status === "ERROR") && (
        <div className="mt-2 flex items-start gap-2 rounded-md border border-destructive/25 bg-destructive/5 p-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
          <p className="text-xs text-destructive">
            {connection?.last_error ?? "Unable to verify this Razorpay connection."}
          </p>
        </div>
      )}

      {connected && connection && isKeys && (
        <div className="mt-2 rounded-md bg-muted/50 p-2 text-xs">
          <p className="text-muted-foreground">
            Webhook URL (Razorpay Dashboard → Account &amp; Settings → Webhooks, {label} mode):
          </p>
          <div className="mt-1 flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate">
              {razorpayWebhookUrl(window.location.origin, connection.id)}
            </code>
            <Button
              variant="ghost"
              size="icon"
              className="size-6"
              aria-label="Copy webhook URL"
              onClick={() => copy(razorpayWebhookUrl(window.location.origin, connection.id))}
            >
              <Copy className="size-3.5" />
            </Button>
          </div>
          <p className="mt-1 text-muted-foreground">
            Events: {RAZORPAY_WEBHOOK_EVENTS.join(", ")}. Use the webhook secret you entered when
            connecting.
          </p>
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {(!connection || !connected) && (
          <Button size="sm" variant={connection ? "outline" : "default"} onClick={onConnectKeys}>
            {connection && isKeys ? "Update API keys" : "Connect with API keys"}
          </Button>
        )}
        {oauthAvailable && !connected && (
          <OAuthButton
            mode={mode}
            busy={connectingOAuth || reconnecting}
            // An OAuth connection re-authorizes in its own mode; otherwise start fresh.
            onStart={(confirmLive) =>
              connection?.auth_type === "oauth"
                ? onReconnectOAuth(connection.id)
                : onConnectOAuth(mode, confirmLive)
            }
          />
        )}
        {connection && status !== "DISCONNECTED" && (
          <>
            <Button
              size="sm"
              variant="outline"
              onClick={() => onVerify(connection.id)}
              disabled={verifying}
            >
              {verifying ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : null}
              Verify
            </Button>
            {connected && isKeys && (
              <Button size="sm" variant="outline" onClick={onConnectKeys}>
                Update API keys
              </Button>
            )}
            {connected && !connection.use_for_agents && (
              <UseForAgentsButton
                mode={mode}
                disabled={savingAgent}
                onConfirm={(confirmLive) => onUseForAgents(connection.id, confirmLive)}
              />
            )}
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="sm" variant="outline" disabled={disconnecting}>
                  {disconnecting ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : null}
                  Disconnect
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Disconnect the {label} Razorpay connection?</AlertDialogTitle>
                  <AlertDialogDescription>
                    ClickAI deletes the stored {label.toLowerCase()} credentials and stops creating{" "}
                    {label.toLowerCase()} payment links. The other mode, your Razorpay account and
                    past payment records are not affected.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={() => onDisconnect(connection.id)}>
                    Disconnect
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        )}
      </div>
    </div>
  );
}

function OAuthButton({
  mode,
  busy,
  onStart,
}: {
  mode: RazorpayMode;
  busy: boolean;
  onStart: (confirmLive: boolean) => void;
}) {
  const button = (onClick?: () => void) => (
    <Button size="sm" variant="outline" disabled={busy} onClick={onClick}>
      {busy ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : null}
      Sign in with Razorpay
    </Button>
  );
  if (mode === "test") return button(() => onStart(false));
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{button()}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Connect your LIVE Razorpay account?</AlertDialogTitle>
          <AlertDialogDescription>
            Razorpay will ask you to let ClickAI create payment links in your live account. Payments
            through this connection move real money.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onStart(true)}>Continue to Razorpay</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function UseForAgentsButton({
  mode,
  disabled,
  onConfirm,
}: {
  mode: RazorpayMode;
  disabled: boolean;
  onConfirm: (confirmLive: boolean) => Promise<void>;
}) {
  if (mode === "test") {
    return (
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => void onConfirm(false)}>
        Use for AI agents
      </Button>
    );
  }
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="sm" variant="outline" disabled={disabled}>
          Use for AI agents
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Let AI agents create LIVE payment links?</AlertDialogTitle>
          <AlertDialogDescription>
            Your AI agents will create real payment links that customers pay with real money,
            instead of test links. Live links also stay off until ClickAI enables them for your
            workspace.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => void onConfirm(true)}>
            Use live connection
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ApiKeyDialog({
  businessId,
  businessName,
  mode,
  onClose,
}: {
  businessId: string;
  businessName: string;
  mode: RazorpayMode;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const connectFn = useServerFn(connectRazorpayWithApiKey);
  const [keyId, setKeyId] = useState("");
  const [keySecret, setKeySecret] = useState("");
  const [webhookSecret, setWebhookSecret] = useState(randomSecret);
  const [confirmLive, setConfirmLive] = useState(false);
  const [saving, setSaving] = useState(false);
  const label = mode === "live" ? "Live" : "Test";
  const prefix = `rzp_${mode}_`;
  const keyLooksRight = keyId.trim().startsWith(prefix);
  // Same minimum as RAZORPAY_MIN_WEBHOOK_SECRET_LENGTH on the server.
  const secretLongEnough = webhookSecret.trim().length >= 24;
  const canSave =
    keyLooksRight && keySecret.trim() && secretLongEnough && (mode === "test" || confirmLive);

  async function save() {
    setSaving(true);
    try {
      await connectFn({ data: { businessId, mode, keyId, keySecret, webhookSecret } });
      await queryClient.invalidateQueries({ queryKey: ["razorpay-connections"] });
      toast.success(`${label} Razorpay connected. Now add the webhook shown on the card.`);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't connect Razorpay.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect {label} Razorpay keys</DialogTitle>
          <DialogDescription>
            For {businessName}. In Razorpay, switch to {label} mode, then Account &amp; Settings →
            API Keys. ClickAI checks the keys with Razorpay before saving them encrypted.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="rzp-key-id">Key ID</Label>
            <Input
              id="rzp-key-id"
              autoComplete="off"
              placeholder={`${prefix}...`}
              value={keyId}
              onChange={(e) => setKeyId(e.target.value)}
            />
            {keyId.trim() && !keyLooksRight && (
              <p className="text-xs text-destructive">
                A {label.toLowerCase()} key starts with {prefix}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="rzp-key-secret">Key Secret</Label>
            <PasswordInput
              id="rzp-key-secret"
              autoComplete="off"
              value={keySecret}
              onChange={(e) => setKeySecret(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="rzp-webhook-secret">Webhook secret</Label>
            <div className="flex gap-1.5">
              <Input
                id="rzp-webhook-secret"
                autoComplete="off"
                className="font-mono text-xs"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label="Copy webhook secret"
                onClick={() => copy(webhookSecret)}
              >
                <Copy className="size-4" />
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Copy this now: you will paste it into the Razorpay webhook after connecting. ClickAI
              will not show it again.
            </p>
            {!secretLongEnough && (
              <p className="text-xs text-destructive">Use at least 24 characters.</p>
            )}
          </div>
          {mode === "live" && (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                checked={confirmLive}
                onCheckedChange={(v) => setConfirmLive(v === true)}
                className="mt-0.5"
              />
              These are live keys: payments made through this connection move real money.
            </label>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={!canSave || saving}>
            {saving ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : null}
            Connect
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
