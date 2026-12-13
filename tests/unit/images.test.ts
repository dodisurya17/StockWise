import { describe, expect, it } from 'vitest';
import {
  MAX_IMAGE_BYTES,
  detectImageMimeFromBytes,
  validateImageUpload,
} from '@/lib/storage/images';

const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const FAKE_SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

describe('private image upload validator', () => {
  it('detects authentic JPEG, PNG, and WebP signatures', () => {
    expect(detectImageMimeFromBytes(VALID_JPEG)).toBe('image/jpeg');
    expect(detectImageMimeFromBytes(VALID_PNG)).toBe('image/png');
    expect(detectImageMimeFromBytes(VALID_WEBP)).toBe('image/webp');
    expect(detectImageMimeFromBytes(FAKE_SVG)).toBeNull();
  });

  it('accepts valid images and rejects SVG, spoofed MIME, empty, and oversized files', () => {
    expect(validateImageUpload(VALID_PNG, 'product.png', 'image/png')).toEqual({
      valid: true,
      detectedMime: 'image/png',
      canonicalExt: 'png',
    });

    expect(validateImageUpload(FAKE_SVG, 'icon.svg', 'image/svg+xml')).toEqual({
      valid: false,
      errorKey: 'errors.imageUnsupportedType',
    });

    // Spoofed SVG renamed to .png with declared image/png MIME
    expect(validateImageUpload(FAKE_SVG, 'spoof.png', 'image/png')).toEqual({
      valid: false,
      errorKey: 'errors.imageSignatureMismatch',
    });

    expect(validateImageUpload(new Uint8Array(0), 'empty.png', 'image/png')).toEqual({
      valid: false,
      errorKey: 'errors.imageEmpty',
    });

    const oversized = new Uint8Array(MAX_IMAGE_BYTES + 1);
    oversized.set(VALID_PNG);
    expect(validateImageUpload(oversized, 'huge.png', 'image/png')).toEqual({
      valid: false,
      errorKey: 'errors.imageTooLarge',
    });
  });
});
