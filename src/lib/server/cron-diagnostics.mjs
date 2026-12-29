export function safeCronErrorDetails(error) {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
    ? error.name
    : "Error";
  const value = error && typeof error === "object" ? error.code : undefined;
  const code = typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value)
      ? value
      : "unknown";
  return { name, code };
}
