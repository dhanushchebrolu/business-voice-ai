/**
 * Razorpay TEST MODE verification helper. Run by the owner, locally:
 *
 *   node --experimental-strip-types scripts/razorpay/check-test-mode.ts <command>
 *
 * Reads only `.env.razorpay-test.local` in the repo root (gitignored by
 * `*.local`):
 *   RAZORPAY_VERIFY_TEST_KEY_ID      rzp_test_...   (refused otherwise)
 *   RAZORPAY_VERIFY_TEST_KEY_SECRET
 *   RAZORPAY_VERIFY_TEST_WEBHOOK_SECRET   (only for `webhook`)
 *   RAZORPAY_VERIFY_APP_URL               (only for `webhook`, default http://localhost:8088;
 *                                          must be localhost)
 *
 * Commands:
 *   verify                      read-only key check, plus a wrong-secret check that must fail
 *   create                      one ₹1 TEST payment link, no customer details, Razorpay notify off
 *   status <plink_id>           Razorpay's status for that link
 *   webhook <plink_id> <connection_id>
 *                               signs a payment_link.paid event built from the link's real
 *                               Razorpay data and POSTs it to the LOCAL app's per-connection
 *                               webhook three times: valid, the same event id again, bad signature
 *
 * Never prints a secret. Uses the same client code as the app
 * (src/lib/razorpay/razorpay-payments.server.ts).
 */
import { createHmac, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  basicApiAuth,
  createPaymentLink,
  getPaymentLinkStatus,
  verifyApiAccess,
} from "../../src/lib/razorpay/razorpay-payments.server.ts";

const ENV_FILE = ".env.razorpay-test.local";

/** Throws unless the key id is a Razorpay TEST key. */
export function assertTestKeyId(keyId: string | undefined): string {
  if (!keyId || !/^rzp_test_[A-Za-z0-9]+$/.test(keyId)) {
    throw new Error("RAZORPAY_VERIFY_TEST_KEY_ID must be a Razorpay TEST key id (rzp_test_...).");
  }
  return keyId;
}

/** Throws unless the URL is this machine: the helper never posts anywhere else. */
export function assertLocalUrl(url: string): string {
  const { hostname } = new URL(url);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
    throw new Error("RAZORPAY_VERIFY_APP_URL must point at localhost.");
  }
  return url.replace(/\/$/, "");
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set in ${ENV_FILE}.`);
  return value;
}

async function main(argv: string[]) {
  if (!existsSync(ENV_FILE)) throw new Error(`Create ${ENV_FILE} in the repo root first.`);
  process.loadEnvFile(ENV_FILE);
  const keyId = assertTestKeyId(process.env["RAZORPAY_VERIFY_TEST_KEY_ID"]);
  const auth = basicApiAuth(keyId, required("RAZORPAY_VERIFY_TEST_KEY_SECRET"));
  const [command, ...args] = argv;

  if (command === "verify") {
    await verifyApiAccess(auth);
    console.log(`OK   rzp_test_ key (${keyId.length} chars) accepted by Razorpay (read-only call)`);
    try {
      await verifyApiAccess(basicApiAuth(keyId, "deliberately-wrong-secret"));
      console.log("FAIL a wrong secret was accepted");
      process.exitCode = 1;
    } catch {
      console.log("OK   a wrong secret is rejected");
    }
    return;
  }

  if (command === "create") {
    const link = await createPaymentLink(auth, {
      amountMinorUnits: 100,
      currency: "INR",
      description: "ClickAI test-mode verification (not a real payment)",
      customerName: undefined,
      customerPhone: undefined,
      customerEmail: undefined,
      referenceId: `clickai-verify-${Date.now()}`,
      notes: { source: "test-mode-verification" },
    });
    console.log(`OK   created ${link.providerPaymentLinkId} status=${link.rawStatus}`);
    console.log(`     ${link.paymentLinkUrl}`);
    return;
  }

  if (command === "status") {
    const id = args[0] ?? "";
    if (!/^plink_[A-Za-z0-9]+$/.test(id)) throw new Error("usage: status <plink_id>");
    const s = await getPaymentLinkStatus(auth, id);
    console.log(
      `OK   ${id} razorpay=${s.rawStatus} clickai=${s.status} amount_paid=${s.amountPaidMinorUnits ?? "-"}`,
    );
    return;
  }

  if (command === "webhook") {
    const [id = "", connectionId = ""] = args;
    if (!/^plink_[A-Za-z0-9]+$/.test(id) || !/^[0-9a-f-]{36}$/i.test(connectionId)) {
      throw new Error("usage: webhook <plink_id> <connection_id>");
    }
    const secret = required("RAZORPAY_VERIFY_TEST_WEBHOOK_SECRET");
    const appUrl = assertLocalUrl(
      process.env["RAZORPAY_VERIFY_APP_URL"] ?? "http://localhost:8088",
    );
    const link = await getPaymentLinkStatus(auth, id);
    if (link.rawStatus !== "paid")
      throw new Error(`${id} is ${link.rawStatus}; pay it with a Razorpay test method first.`);
    const body = JSON.stringify({
      entity: "event",
      event: "payment_link.paid",
      contains: ["payment_link"],
      payload: {
        payment_link: {
          entity: { id, status: "paid", amount_paid: link.amountPaidMinorUnits, currency: "INR" },
        },
      },
      created_at: Math.floor(Date.now() / 1000),
    });
    const sign = (s: string) => createHmac("sha256", s).update(body).digest("hex");
    const eventId = `evt_verify_${randomUUID().replaceAll("-", "")}`;
    const post = async (signature: string) => {
      const res = await fetch(`${appUrl}/api/public/webhooks/razorpay-payments/${connectionId}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": signature,
          "x-razorpay-event-id": eventId,
        },
        body,
      });
      return `${res.status} ${await res.text()}`;
    };
    console.log(`1 valid      -> ${await post(sign(secret))}   (expect 200 captured)`);
    console.log(`2 same event -> ${await post(sign(secret))}   (expect 200 duplicate)`);
    console.log(`3 bad sig    -> ${await post(sign("not-the-secret"))}   (expect 401)`);
    return;
  }

  throw new Error(
    "commands: verify | create | status <plink_id> | webhook <plink_id> <connection_id>",
  );
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll("\\", "/").replace(/^\//, "")}`) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    // Error messages here never contain a secret (Razorpay errors carry only descriptions).
    console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
