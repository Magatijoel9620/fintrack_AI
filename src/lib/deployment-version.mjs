import { createHash } from "node:crypto";

/**
 * Create a short, non-secret identifier that changes for every Vercel
 * deployment. Hashing keeps the value within Next.js deploymentId limits and
 * avoids exposing the raw Vercel deployment identifier in rendered markup.
 *
 * @param {Record<string, string | undefined>} [environment]
 * @returns {string}
 */
export function createDeploymentVersion(environment = process.env) {
  const seed = [
    environment.VERCEL_DEPLOYMENT_ID,
    environment.VERCEL_URL,
    environment.VERCEL_GIT_COMMIT_SHA,
    environment.GIT_COMMIT_SHA,
  ]
    .map((value) => String(value ?? "").trim())
    .find(Boolean) ?? (environment.NODE_ENV === "development" ? "finai-local-development" : "finai-local-build");

  return createHash("sha256").update(seed).digest("hex").slice(0, 24);
}

/**
 * Read the build-time value injected by next.config.ts. The fallback also
 * keeps local development and non-Vercel deployments functional.
 *
 * @param {Record<string, string | undefined>} [environment]
 * @returns {string}
 */
export function getDeploymentVersion(environment = process.env) {
  const injected = String(environment.FINAI_DEPLOYMENT_VERSION ?? "").trim();
  return injected || createDeploymentVersion(environment);
}
