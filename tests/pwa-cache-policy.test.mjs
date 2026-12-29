import test from "node:test";
import assert from "node:assert/strict";
import {
  isNetworkOnlyApi,
  isNetworkOnlyNavigation,
  isNetworkOnlyRsc,
  isNetworkOnlyServerAction,
} from "../src/lib/pwa-cache-policy.mjs";

const origin = "https://finai.hempongroup.co.ke";
const match = (path, request, sameOrigin = true) => ({
  url: new URL(path, origin),
  request,
  sameOrigin,
});

test("document navigations always bypass the runtime cache", () => {
  assert.equal(
    isNetworkOnlyNavigation(match("/dashboard", { mode: "navigate" })),
    true,
  );
  assert.equal(
    isNetworkOnlyNavigation(match("/dashboard", { mode: "cors" })),
    false,
  );
  assert.equal(
    isNetworkOnlyNavigation(match("/dashboard", { mode: "navigate" }, false)),
    false,
  );
});

test("Server Action POSTs always bypass the runtime cache", () => {
  assert.equal(
    isNetworkOnlyServerAction(match("/?view=ai", { method: "POST" })),
    true,
  );
  assert.equal(
    isNetworkOnlyServerAction(match("/api/example", { method: "GET" })),
    false,
  );
  assert.equal(
    isNetworkOnlyServerAction(match("/", { method: "POST" }, false)),
    false,
  );
});

test("RSC and Pages Router data requests always bypass the runtime cache", () => {
  assert.equal(
    isNetworkOnlyRsc(
      match("/dashboard", { headers: new Headers({ RSC: "1" }) }),
    ),
    true,
  );
  assert.equal(
    isNetworkOnlyRsc(
      match("/dashboard", { headers: new Headers({ "Next-Router-Prefetch": "1" }) }),
    ),
    true,
  );
  assert.equal(isNetworkOnlyRsc(match("/dashboard?_rsc=abc", { headers: new Headers() })), true);
  assert.equal(isNetworkOnlyRsc(match("/_next/data/build/dashboard.json", { headers: new Headers() })), true);
  assert.equal(isNetworkOnlyRsc(match("/dashboard", { headers: new Headers() })), false);
});

test("same-origin API responses always use the network", () => {
  assert.equal(isNetworkOnlyApi(match("/api/deployment-version", {})), true);
  assert.equal(isNetworkOnlyApi(match("/api", {})), true);
  assert.equal(isNetworkOnlyApi(match("/dashboard", {})), false);
  assert.equal(isNetworkOnlyApi(match("/api/deployment-version", {}, false)), false);
});
