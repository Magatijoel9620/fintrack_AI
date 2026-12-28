import test from "node:test";
import assert from "node:assert/strict";
import { isAuthorizedCronRequest } from "../src/lib/server/cron-auth.mjs";

const SECRET = "finai-cron-test-secret-which-is-at-least-32-characters";
const request = (authorization = "") => new Request("https://finai.example/api/cron/job", {
  method: "POST", headers: authorization ? { authorization } : {},
});

test("accepts the configured bearer secret", () => {
  assert.equal(isAuthorizedCronRequest(request(`Bearer ${SECRET}`), SECRET), true);
});

test("rejects missing, malformed and incorrect bearer credentials", () => {
  assert.equal(isAuthorizedCronRequest(request(), SECRET), false);
  assert.equal(isAuthorizedCronRequest(request(SECRET), SECRET), false);
  assert.equal(isAuthorizedCronRequest(request("Bearer wrong-secret-value"), SECRET), false);
});

test("rejects missing or weak configured secrets", () => {
  assert.equal(isAuthorizedCronRequest(request(`Bearer ${SECRET}`), undefined), false);
  assert.equal(isAuthorizedCronRequest(request("Bearer short"), "short"), false);
});

test("rejects credentials with a different byte length", () => {
  assert.equal(isAuthorizedCronRequest(request("Bearer x"), SECRET), false);
});
