import type { NextConfig } from "next";
import withPWA from "@ducanh2912/next-pwa";
import { createDeploymentVersion } from "./src/lib/deployment-version.mjs";
import {
  isNetworkOnlyApi,
  isNetworkOnlyNavigation,
  isNetworkOnlyRsc,
  isNetworkOnlyServerAction,
} from "./src/lib/pwa-cache-policy.mjs";

// Vercel exposes this unique deployment identifier at build and runtime.
// The helper hashes it into a short value accepted by Next.js deploymentId.
const deploymentVersion = createDeploymentVersion();

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  deploymentId: deploymentVersion,
  // This is a public, non-secret build fingerprint used by the runtime guard.
  // Injecting it at build time keeps the HTML and version endpoint in sync even
  // when a hosting runtime does not expose build variables to the function.
  env: {
    FINAI_DEPLOYMENT_VERSION: deploymentVersion,
  },
  // Receipt/invoice images are base64-encoded in Server Action payloads. The
  // scanner accepts source images up to 5 MB, so retain headroom for base64.
  experimental: { serverActions: { bodySizeLimit: "8mb" } },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=()" },
        ],
      },
    ];
  },
  distDir: process.env.NODE_ENV === "development" ? ".next-dev" : ".next",
  images: { remotePatterns: [] },
};

export default withPWA({
  dest: "public",
  register: true,
  disable: process.env.NODE_ENV === "development",
  // Dynamic documents and RSC payloads must always match the active build.
  cacheStartUrl: false,
  cacheOnFrontEndNav: false,
  extendDefaultRuntimeCaching: false,
  workboxOptions: {
    // Workbox GenerateSW lifecycle options belong inside workboxOptions.
    skipWaiting: true,
    clientsClaim: true,
    cleanupOutdatedCaches: true,
    runtimeCaching: [
      { urlPattern: isNetworkOnlyNavigation, handler: "NetworkOnly" },
      {
        urlPattern: isNetworkOnlyServerAction,
        method: "POST",
        handler: "NetworkOnly",
      },
      { urlPattern: isNetworkOnlyRsc, handler: "NetworkOnly" },
      { urlPattern: isNetworkOnlyApi, handler: "NetworkOnly" },
      {
        urlPattern: ({ request, sameOrigin }) =>
          sameOrigin && request.destination === "image",
        handler: "StaleWhileRevalidate",
        options: {
          cacheName: "finai-image-assets",
          expiration: { maxEntries: 64, maxAgeSeconds: 30 * 24 * 60 * 60 },
          cacheableResponse: { statuses: [200] },
        },
      },
    ],
  },
})(nextConfig);
