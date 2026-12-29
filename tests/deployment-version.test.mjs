import test from "node:test";
import assert from "node:assert/strict";
import {
  createDeploymentVersion,
  getDeploymentVersion,
} from "../src/lib/deployment-version.mjs";

const isFingerprint = (value) => /^[a-f0-9]{24}$/.test(value);

test("deployment fingerprints are short, stable and URL-safe", () => {
  const environment = { VERCEL_DEPLOYMENT_ID: "dpl_example-deployment-123" };
  const first = createDeploymentVersion(environment);
  const second = createDeploymentVersion(environment);

  assert.equal(first, second);
  assert.equal(isFingerprint(first), true);
});

test("a new Vercel deployment receives a different fingerprint", () => {
  const first = createDeploymentVersion({ VERCEL_DEPLOYMENT_ID: "dpl_first" });
  const second = createDeploymentVersion({ VERCEL_DEPLOYMENT_ID: "dpl_second" });

  assert.notEqual(first, second);
});

test("deployment ID takes precedence over URL and commit fallbacks", () => {
  const actual = createDeploymentVersion({
    VERCEL_DEPLOYMENT_ID: "dpl_primary",
    VERCEL_URL: "finai-preview.vercel.app",
    VERCEL_GIT_COMMIT_SHA: "abc123",
  });
  const expected = createDeploymentVersion({ VERCEL_DEPLOYMENT_ID: "dpl_primary" });

  assert.equal(actual, expected);
});

test("URL and commit SHA are supported when deployment ID is unavailable", () => {
  const byUrl = createDeploymentVersion({ VERCEL_URL: "finai-a.vercel.app" });
  const byCommit = createDeploymentVersion({ VERCEL_GIT_COMMIT_SHA: "commit-a" });

  assert.equal(isFingerprint(byUrl), true);
  assert.equal(isFingerprint(byCommit), true);
  assert.notEqual(byUrl, byCommit);
});

test("runtime reads the build-time injected fingerprint", () => {
  assert.equal(
    getDeploymentVersion({ FINAI_DEPLOYMENT_VERSION: "build-fingerprint" }),
    "build-fingerprint",
  );
});

test("local environments have a deterministic fallback", () => {
  const first = createDeploymentVersion({ NODE_ENV: "development" });
  const second = createDeploymentVersion({ NODE_ENV: "development" });

  assert.equal(first, second);
  assert.equal(isFingerprint(first), true);
});
