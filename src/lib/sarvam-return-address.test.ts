import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sarvamReturnParams } from "./sarvam-return-address.ts";

test("the pasted loopback address gives the code and state; anything else says why not", () => {
  assert.deepEqual(
    sarvamReturnParams(" http://127.0.0.1:47291/clickai-sarvam-callback?code=c1&state=s1 "),
    { code: "c1", state: "s1" },
  );
  assert.match(
    (sarvamReturnParams("http://127.0.0.1:47291/x?error=access_denied") as { error: string }).error,
    /access_denied/,
  );
  assert.ok("error" in sarvamReturnParams("http://127.0.0.1:47291/x?code=c1"));
  assert.ok("error" in sarvamReturnParams("c1"));
});

test("without Sarvam's allow-list the sign-in uses the loopback address and asks for it back", () => {
  const src = readFileSync(new URL("./sarvam-agent-builder.functions.ts", import.meta.url), "utf8");
  assert.match(
    src,
    /SARVAM_LOOPBACK_CALLBACK = "http:\/\/127\.0\.0\.1:47291\/clickai-sarvam-callback"/,
  );
  assert.match(
    src,
    /SARVAM_OAUTH_CALLBACK_ALLOWLISTED"\] !== "true"\) return SARVAM_LOOPBACK_CALLBACK/,
  );
  assert.match(src, /pasteBack: redirectUri === SARVAM_LOOPBACK_CALLBACK/);
});
