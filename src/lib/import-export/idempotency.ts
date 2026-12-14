import { createHash } from 'node:crypto';

/**
 * Fixed StockWise namespace UUID for RFC 4122 / RFC 9562 Version 5 (SHA-1 name-based)
 * Opening Stock product-group idempotency keys.
 * Must stay bit-for-bit identical to `private.opening_stock_group_idempotency_key` in PostgreSQL.
 */
export const STOCKWISE_IMPORT_UUIDV5_NAMESPACE = '9b7e2f40-6b8a-4d3e-9a1c-4f2d8e7c5a31';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Genuine RFC 4122 / RFC 9562 Version 5 (SHA-1) UUID derivation.
 * Mirrors PostgreSQL `private.uuid_v5(UUID, TEXT)` byte-for-byte.
 */
export function computeUuidV5(namespaceUuid: string, name: string): string {
  if (!UUID_REGEX.test(namespaceUuid)) {
    throw new Error('Invalid RFC 4122 namespace UUID.');
  }
  const nsBytes = Buffer.from(namespaceUuid.replace(/-/g, ''), 'hex');
  const nameBytes = Buffer.from(name, 'utf8');
  const hash = createHash('sha1').update(nsBytes).update(nameBytes).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));

  // RFC 4122 version 5 (0101xxxx) and variant (10xxxxxx)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic RFC 4122 UUIDv5 idempotency key for an Opening Stock product group.
 * Mirrors PostgreSQL `private.opening_stock_group_idempotency_key(import_job_id, product_id)`.
 */
export function computeOpeningStockGroupIdempotencyKey(
  importJobId: string,
  productId: string,
): string {
  return computeUuidV5(
    STOCKWISE_IMPORT_UUIDV5_NAMESPACE,
    `opening_stock:${importJobId.toLowerCase()}:${productId.toLowerCase()}`,
  );
}
