import { test } from "node:test";
import assert from "node:assert/strict";
import { assertTestKeyId, assertLocalUrl } from "./check-test-mode.ts";

test("only Razorpay TEST key ids are accepted", () => {
  assert.equal(assertTestKeyId("rzp_test_Abc123"), "rzp_test_Abc123");
  for (const bad of [
    undefined,
    "",
    "rzp_live_Abc123",
    "rzp_test_",
    "rzp_test_Abc 1",
    "pk_test_x",
  ]) {
    assert.throws(() => assertTestKeyId(bad), /TEST key id/, String(bad));
  }
});

test("webhook replays only ever go to this machine", () => {
  assert.equal(assertLocalUrl("http://localhost:8088/"), "http://localhost:8088");
  assert.equal(assertLocalUrl("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  for (const bad of [
    "https://app.clickai.in",
    "http://localhost.evil.test",
    "http://10.0.0.5:8088",
  ]) {
    assert.throws(() => assertLocalUrl(bad), /localhost/, bad);
  }
});
