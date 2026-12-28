const IMAGE_DATA_URI = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Accept only bounded, base64-encoded JPEG, PNG or WebP data URIs. */
export function isValidImageDataUri(value) {
  if (typeof value !== 'string' || value.length > 7_000_000) return false;
  const match = IMAGE_DATA_URI.exec(value);
  if (!match) return false;
  const payload = match[1];
  if (payload.length % 4 !== 0) return false;
  const estimatedBytes = Math.floor((payload.length * 3) / 4)
    - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
  return estimatedBytes > 0 && estimatedBytes <= MAX_IMAGE_BYTES;
}
