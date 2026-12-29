/**
 * @typedef {Object} WorkboxRouteMatchContext
 * @property {Request} request
 * @property {URL} url
 * @property {boolean} sameOrigin
 */

/** Keep document navigations on the network; never replay old HTML from CacheStorage. */
/** @param {WorkboxRouteMatchContext} context */
export function isNetworkOnlyNavigation({ request, sameOrigin }) {
  return sameOrigin && request.mode === "navigate";
}

/** Server Actions are POSTs and must always reach the deployment serving this domain. */
/** @param {WorkboxRouteMatchContext} context */
export function isNetworkOnlyServerAction({ request, sameOrigin }) {
  return sameOrigin && request.method.toUpperCase() === "POST";
}

/** React Server Component payloads and App/Pages Router data must not be replayed across builds. */
/** @param {WorkboxRouteMatchContext} context */
export function isNetworkOnlyRsc({ request, url, sameOrigin }) {
  if (!sameOrigin) return false;

  return (
    request.headers.get("RSC") === "1" ||
    request.headers.has("Next-Router-Prefetch") ||
    request.headers.has("Next-Router-Segment-Prefetch") ||
    url.searchParams.has("_rsc") ||
    url.pathname.startsWith("/_next/data/")
  );
}

/** Keep all same-origin API responses live, including the deployment-version probe. */
/** @param {WorkboxRouteMatchContext} context */
export function isNetworkOnlyApi({ url, sameOrigin }) {
  return sameOrigin && (url.pathname === "/api" || url.pathname.startsWith("/api/"));
}
