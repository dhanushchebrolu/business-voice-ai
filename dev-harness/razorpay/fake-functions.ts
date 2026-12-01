/**
 * Harness only: in-memory stand-ins for the Razorpay / payment-link server
 * functions, enough to drive the real RazorpayCard and Payments page. They
 * mimic the server's visible rules (key prefix must match the mode, live
 * links need the deployment switch and confirmation) but call nothing.
 */
type Mode = "test" | "live";

const BUSINESS = { id: "11111111-1111-4111-8111-111111111111", name: "Smile Dental (fake)" };
const state = {
  liveLinksEnabled: false,
  connections: [] as Record<string, unknown>[],
  payments: [] as Record<string, unknown>[],
};

export function setLiveLinksEnabled(on: boolean) {
  state.liveLinksEnabled = on;
}

const wait = () => new Promise((r) => setTimeout(r, 250));

export async function listOrgBusinessesForRazorpay() {
  return [BUSINESS];
}
export async function getRazorpayIntegrationStatus() {
  return { oauthModes: { test: true, live: true }, liveLinksEnabled: state.liveLinksEnabled };
}
export async function listRazorpayConnections() {
  return state.connections.map((c) => ({ ...c }));
}
export async function startRazorpayConnection() {
  throw new Error("OAuth is not configured in the harness.");
}
export const reconnectRazorpayConnection = startRazorpayConnection;

export async function connectRazorpayWithApiKey({
  data,
}: {
  data: { businessId: string; mode: Mode; keyId: string; keySecret: string; webhookSecret: string };
}) {
  await wait();
  if (!data.keyId.startsWith(`rzp_${data.mode}_`)) {
    throw new Error(`That is not a ${data.mode} key.`);
  }
  if (data.keySecret === "bad") throw new Error("Razorpay rejected this Key ID and Key Secret.");
  const existing = state.connections.find((c) => c["mode"] === data.mode);
  const row = {
    id: existing?.["id"] ?? crypto.randomUUID(),
    business_id: data.businessId,
    mode: data.mode,
    auth_type: "api_key",
    key_id: data.keyId,
    use_for_agents: existing?.["use_for_agents"] ?? false,
    connection_status: "CONNECTED",
    merchant_status: null,
    razorpay_account_id: null,
    business_name: null,
    display_name: null,
    email: null,
    phone: null,
    connected_at: new Date().toISOString(),
    last_verified_at: new Date().toISOString(),
    disconnected_at: null,
    last_error: null,
  };
  state.connections = [...state.connections.filter((c) => c["mode"] !== data.mode), row];
  return { connectionId: row.id as string };
}

export async function verifyRazorpayConnection() {
  await wait();
  return { status: "CONNECTED" };
}

export async function disconnectRazorpayConnection({ data }: { data: { connectionId: string } }) {
  const c = state.connections.find((x) => x["id"] === data.connectionId);
  if (c) Object.assign(c, { connection_status: "DISCONNECTED", use_for_agents: false });
  return { ok: true };
}

export async function setRazorpayAgentConnection({
  data,
}: {
  data: { connectionId: string | null; confirmLive?: boolean };
}) {
  const target = state.connections.find((c) => c["id"] === data.connectionId);
  if (target?.["mode"] === "live" && !data.confirmLive) throw new Error("Confirm live.");
  for (const c of state.connections) c["use_for_agents"] = c === target;
  return { ok: true };
}

export async function listPaymentRequests() {
  return state.payments.map((p) => ({ ...p }));
}

export async function createRazorpayPaymentLink({
  data,
}: {
  data: {
    mode: Mode;
    amountRupees: number;
    description: string;
    customerName?: string;
    idempotencyKey: string;
    confirmLive?: boolean;
  };
}) {
  await wait();
  if (data.mode === "live" && !state.liveLinksEnabled) {
    throw new Error("Live payment links are switched off on this deployment.");
  }
  if (data.mode === "live" && !data.confirmLive) throw new Error("Confirm live.");
  const same = state.payments.find((p) => p["idempotencyKey"] === data.idempotencyKey);
  if (same) return same;
  const n = state.payments.length + 1;
  const row = {
    id: crypto.randomUUID(),
    idempotencyKey: data.idempotencyKey,
    businessId: BUSINESS.id,
    bookingId: null,
    mode: data.mode,
    source: "manual",
    description: data.description,
    customerName: data.customerName ?? null,
    status: "PENDING",
    amountMinorUnits: Math.round(data.amountRupees * 100),
    currency: "INR",
    provider: "razorpay",
    providerReference: `plink_fake${n}`,
    paymentLinkUrl: `https://rzp.io/i/fake${n}`,
    lastError: null,
    createdAt: new Date().toISOString(),
    capturedAt: null,
    expiresAt: null,
    bookingCustomerName: null,
    bookingStartAt: null,
  };
  state.payments.unshift(row);
  return row;
}

export async function getPaymentLinkProviderStatus() {
  await wait();
  return { providerStatus: "PENDING", amountPaidMinorUnits: null };
}
