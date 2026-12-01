import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * The Razorpay OAuth callback is public and carries no ClickAI session, so it
 * must not complete anything (PR #6 review, M1). createFileRoute handlers
 * can't be imported by this test runner, so this is a source scan; the
 * behaviour is tested in razorpay-oauth-binding.test.ts.
 */

const dir = dirname(fileURLToPath(import.meta.url));
const code = readFileSync(join(dir, "callback.ts"), "utf8").replace(/\/\*\*[\s\S]*?\*\//g, "");

describe("the public callback redeems nothing", () => {
  test("it never consumes the state, exchanges the code, or touches the database", () => {
    for (const forbidden of [
      "consumeOAuthState",
      "completeRazorpayOAuth",
      "exchangeAuthorizationCode",
      "supabaseAdmin",
      "client.server",
    ]) {
      assert.equal(code.includes(forbidden), false, `callback must not use ${forbidden}`);
    }
  });

  test("it only redirects to the app page built by callbackRedirectLocation, uncached and without a Referer", () => {
    assert.match(code, /callbackRedirectLocation\(new URL\(request\.url\)\.searchParams\)/);
    assert.match(code, /status: 302/);
    assert.match(code, /"Cache-Control": "no-store"/);
    assert.match(code, /"Referrer-Policy": "no-referrer"/);
    assert.doesNotMatch(code, /console\.(log|error|info|warn)/);
  });
});

describe("the app page completes it as the signed-in user", () => {
  const page = readFileSync(join(dir, "../../../../app.integrations.tsx"), "utf8");
  const fns = readFileSync(join(dir, "../../../../../lib/razorpay.functions.ts"), "utf8");

  test("the page strips the code from the address bar before calling the server", () => {
    const strip = page.indexOf("window.history.replaceState");
    const call = page.indexOf("completeRazorpayFn({");
    assert.ok(strip > -1 && call > -1 && strip < call);
  });

  test("completion is authenticated and bound to the session user, never a browser-sent identity", () => {
    assert.match(
      fns,
      /export const completeRazorpayConnection = createServerFn\(\{ method: "POST" \}\)\s*\.middleware\(\[requireSupabaseAuth\]\)/,
    );
    assert.match(fns, /userId: context\.userId,\s*state: data\.state,\s*code: data\.code,/);
    const schema = fns.slice(
      fns.indexOf("const completeInputSchema"),
      fns.indexOf("});", fns.indexOf("const completeInputSchema")),
    );
    assert.doesNotMatch(schema, /organization|business|userId|mode/i);
  });
});
