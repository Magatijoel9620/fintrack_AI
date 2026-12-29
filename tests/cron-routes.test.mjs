import test from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { createCronHandler } from "../src/lib/server/cron-route-handler.mjs";

const SECRET = "finai-cron-test-secret-that-is-longer-than-32-characters";
const endpoints = [
  {
    jobName: "business-alerts",
    failureCode: "business_alerts_failed",
    logLabel: "Business alert",
  },
  {
    jobName: "platform-metrics",
    failureCode: "platform_metrics_failed",
    logLabel: "Platform metrics",
  },
  {
    jobName: "notification-delivery",
    failureCode: "notification_delivery_failed",
    logLabel: "Notification delivery",
  },
];

function withCronSecret(secret, action) {
  const previous = process.env.CRON_SECRET;
  if (secret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = secret;
  return Promise.resolve().then(action).finally(() => {
    if (previous === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previous;
  });
}

function makeHandler(endpoint, runJob) {
  return createCronHandler({ ...endpoint, runJob });
}

function request(method, authorization) {
  return new Request("https://finai.example/api/cron/test", {
    method,
    headers: authorization ? { authorization } : {},
  });
}

async function responseBody(response) {
  return response.json();
}

for (const endpoint of endpoints) {
  test(`${endpoint.jobName} rejects requests when CRON_SECRET is unset`, async () => {
    let executions = 0;
    const handler = makeHandler(endpoint, async () => { executions += 1; return {}; });
    await withCronSecret(undefined, async () => {
      const response = await handler(request("POST", `Bearer ${SECRET}`));
      assert.equal(response.status, 401);
      assert.deepEqual(await responseBody(response), { ok: false, error: "unauthorized" });
    });
    assert.equal(executions, 0);
  });

  test(`${endpoint.jobName} rejects missing and invalid authorization`, async () => {
    let executions = 0;
    const handler = makeHandler(endpoint, async () => { executions += 1; return {}; });
    await withCronSecret(SECRET, async () => {
      const missing = await handler(request("POST"));
      const invalid = await handler(request("POST", "Bearer incorrect-token"));
      assert.equal(missing.status, 401);
      assert.equal(invalid.status, 401);
    });
    assert.equal(executions, 0);
  });

  test(`${endpoint.jobName} runs the job for a valid bearer token`, async () => {
    let executions = 0;
    const handler = makeHandler(endpoint, async () => {
      executions += 1;
      return { skipped: false, processed: 3 };
    });
    await withCronSecret(SECRET, async () => {
      const response = await handler(request("POST", `Bearer ${SECRET}`));
      assert.equal(response.status, 200);
      assert.deepEqual(await responseBody(response), {
        ok: true,
        job: endpoint.jobName,
        skipped: false,
        processed: 3,
      });
    });
    assert.equal(executions, 1);
  });

  test(`${endpoint.jobName} accepts authenticated Vercel Cron GET requests`, async () => {
    let executions = 0;
    const handler = makeHandler(endpoint, async () => { executions += 1; return {}; });
    await withCronSecret(SECRET, async () => {
      const response = await handler(request("GET", `Bearer ${SECRET}`));
      assert.equal(response.status, 200);
      assert.equal((await responseBody(response)).ok, true);
    });
    assert.equal(executions, 1);
  });

  test(`${endpoint.jobName} returns a safe 500 when job execution fails`, async () => {
    const handler = makeHandler(endpoint, async () => {
      throw Object.assign(new Error("sensitive financial detail"), { code: "failed-precondition" });
    });
    const errorLog = mock.method(console, "error", () => {});
    try {
      await withCronSecret(SECRET, async () => {
        const response = await handler(request("POST", `Bearer ${SECRET}`));
        assert.equal(response.status, 500);
        assert.deepEqual(await responseBody(response), { ok: false, error: endpoint.failureCode });
      });
      assert.equal(errorLog.mock.calls.length, 1);
      assert.equal(JSON.stringify(errorLog.mock.calls[0].arguments).includes("sensitive financial detail"), false);
      assert.equal(JSON.stringify(errorLog.mock.calls[0].arguments).includes(SECRET), false);
    } finally {
      errorLog.mock.restore();
    }
  });
}
