export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export type AllowedImageMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type PrivateImageBucket = 'product-images' | 'business-assets';

const ALLOWED_EXTENSION_BY_MIME: Record<AllowedImageMime, readonly string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
};

const CANONICAL_EXTENSION_BY_MIME: Record<AllowedImageMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export interface ImageValidationResult {
  valid: boolean;
  detectedMime?: AllowedImageMime;
  canonicalExt?: string;
  errorKey?:
    | 'errors.imageEmpty'
    | 'errors.imageTooLarge'
    | 'errors.imageUnsupportedType'
    | 'errors.imageSignatureMismatch';
}

/**
 * Inspects binary magic bytes to identify JPEG, PNG, or WebP images.
 * Explicitly rejects SVG, HTML, executables, and arbitrary binary payloads.
 */
export function detectImageMimeFromBytes(bytes: Uint8Array): AllowedImageMime | null {
  if (bytes.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: "RIFF" (52 49 46 46) .... "WEBP" (57 45 42 50)
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Validates file size, extension, declared MIME, and binary magic bytes (Master Spec E3 & M1 hardening).
 */
export function validateImageUpload(
  bytes: Uint8Array,
  filename: string,
  declaredMime: string,
): ImageValidationResult {
  if (bytes.length === 0) {
    return { valid: false, errorKey: 'errors.imageEmpty' };
  }

  if (bytes.length > MAX_IMAGE_BYTES) {
    return { valid: false, errorKey: 'errors.imageTooLarge' };
  }

  const normalizedMime = declaredMime.trim().toLowerCase() as AllowedImageMime;
  if (!(normalizedMime in ALLOWED_EXTENSION_BY_MIME)) {
    return { valid: false, errorKey: 'errors.imageUnsupportedType' };
  }

  const lowerName = filename.trim().toLowerCase();
  const allowedExts = ALLOWED_EXTENSION_BY_MIME[normalizedMime];
  if (!allowedExts.some((ext) => lowerName.endsWith(ext))) {
    return { valid: false, errorKey: 'errors.imageUnsupportedType' };
  }

  const detectedMime = detectImageMimeFromBytes(bytes);
  if (!detectedMime || detectedMime !== normalizedMime) {
    return { valid: false, errorKey: 'errors.imageSignatureMismatch' };
  }

  return {
    valid: true,
    detectedMime,
    canonicalExt: CANONICAL_EXTENSION_BY_MIME[detectedMime],
  };
}
