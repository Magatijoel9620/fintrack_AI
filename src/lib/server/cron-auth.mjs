import { timingSafeEqual } from "node:crypto";

/** Require a long random secret and compare without leaking its contents. */
export function isAuthorizedCronRequest(request, configuredSecret) {
  if (typeof configuredSecret !== "string" || configuredSecret.length < 32) return false;
  const header = request?.headers?.get?.("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const supplied = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(configuredSecret, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
