import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidImageDataUri } from '../src/lib/image-input.mjs';

test('accepts supported base64 image data URIs', () => {
  for (const mime of ['image/jpeg', 'image/png', 'image/webp']) {
    assert.equal(isValidImageDataUri(`data:${mime};base64,YWJj`), true);
  }
});

test('rejects non-image, unsupported and malformed data URIs', () => {
  for (const value of [
    '', 'https://example.com/image.jpg', 'data:text/html;base64,PGgxPg==',
    'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/jpeg;base64,not base64',
    'data:image/jpeg;base64,abc', 'data:image/jpeg;base64,####', null,
  ]) assert.equal(isValidImageDataUri(value), false);
});

test('rejects images exceeding the 5 MB decoded size limit', () => {
  const oversizedPayload = 'A'.repeat(7_000_000);
  assert.equal(isValidImageDataUri(`data:image/png;base64,${oversizedPayload}`), false);
});
