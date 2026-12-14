import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const mockRevalidatePath = vi.fn();
vi.mock('next/cache', () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

const mockRequireAuthenticatedOwner = vi.fn();
vi.mock('@/lib/security/owner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/security/owner')>();
  return {
    ...actual,
    requireAuthenticatedOwner: (...args: unknown[]) => mockRequireAuthenticatedOwner(...args),
  };
});

import { createAndPostInventoryTransactionAction } from '@/lib/actions/inventory-transactions';
import { mapServerError } from '@/lib/actions/error-mapper';
import { formatDate, parseValidatedIsoDateOnly } from '@/lib/i18n/format';
import { createAndPostInventoryTransactionInputSchema } from '@/lib/inventory/contracts';

const VALID_IDEMPOTENCY_KEY = '11111111-1111-4111-8111-111111111111';
const VALID_PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
const VALID_BATCH_ID = '33333333-3333-4333-8333-333333333333';
const VALID_UNIT_ID = '44444444-4444-4444-8444-444444444444';
const VALID_LOCATION_ID = '55555555-5555-4555-8555-555555555555';

interface MockDbFixture {
  existingTx?: { id: string } | null;
  existingTxSequence?: Array<{ id: string } | null>;
  timezone?: string;
  location?: { id: string; is_active: boolean } | null;
  products?: Array<{ id: string; tracks_expiry: boolean; base_unit_id: string }>;
  conversions?: Array<{ product_id: string; from_unit_id: string; conversion_factor: number }>;
  batches?: Array<{
    batch_id: string;
    product_id: string;
    quantity_on_hand: number;
    stock_batches: { expiry_date: string };
  }>;
  rpcResult?: { data: unknown; error: unknown };
}

function createMockSupabase(fixture: MockDbFixture) {
  const rpc = vi.fn().mockResolvedValue(
    fixture.rpcResult ?? {
      data: {
        transaction_id: 'tx-1',
        transaction_number: 'TRX-OUT-20261214-000001',
        transaction_type: 'stock_out',
        posted_at: '2026-12-14T03:00:00Z',
        idempotent_replay: false,
      },
      error: null,
    },
  );

  let idempotencyLookupCount = 0;

  const from = vi.fn((table: string) => {
    if (table === 'inventory_transactions') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: vi.fn().mockImplementation(async () => {
              const idx = idempotencyLookupCount;
              idempotencyLookupCount += 1;
              const data =
                fixture.existingTxSequence !== undefined
                  ? (fixture.existingTxSequence[
                      Math.min(idx, fixture.existingTxSequence.length - 1)
                    ] ?? null)
                  : (fixture.existingTx ?? null);
              return { data, error: null };
            }),
          }),
        }),
      };
    }
    if (table === 'business_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: vi.fn().mockResolvedValue({
              data: { timezone: fixture.timezone ?? 'Asia/Jakarta' },
              error: null,
            }),
          }),
        }),
      };
    }
    if (table === 'locations') {
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data:
                  fixture.location === undefined
                    ? { id: VALID_LOCATION_ID, is_active: true }
                    : fixture.location,
                error: null,
              }),
            }),
          }),
        }),
      };
    }
    if (table === 'products') {
      return {
        select: () => ({
          in: vi.fn().mockResolvedValue({
            data: fixture.products ?? [
              { id: VALID_PRODUCT_ID, tracks_expiry: true, base_unit_id: VALID_UNIT_ID },
            ],
            error: null,
          }),
        }),
      };
    }
    if (table === 'product_unit_conversions') {
      return {
        select: () => ({
          in: vi.fn().mockResolvedValue({
            data: fixture.conversions ?? [],
            error: null,
          }),
        }),
      };
    }
    if (table === 'batch_inventory_balances') {
      return {
        select: () => ({
          eq: () => ({
            in: vi.fn().mockResolvedValue({
              data: fixture.batches ?? [],
              error: null,
            }),
          }),
        }),
      };
    }
    throw new Error(`Unexpected table query: ${table}`);
  });

  return {
    from,
    rpc,
    getIdempotencyLookupCount: () => idempotencyLookupCount,
  };
}

describe('M4 Phase 2 Remediation — Contract, Server Action & Date-Only Formatting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Date-only formatting & validation (src/lib/i18n/format.ts)', () => {
    it('preserves exact calendar day for YYYY-MM-DD across Asia/Jakarta, UTC, America/New_York, and Pacific/Honolulu', () => {
      const zones = ['Asia/Jakarta', 'UTC', 'America/New_York', 'Pacific/Honolulu'] as const;
      for (const timeZone of zones) {
        const formattedEn = formatDate('2026-12-14', { locale: 'en', timeZone });
        expect(formattedEn).toContain('Dec 14, 2026');

        const formattedId = formatDate('2026-12-14', { locale: 'id', timeZone });
        expect(formattedId).toContain('14');
        expect(formattedId).toContain('2026');
      }
    });

    it('preserves month and year boundaries for date-only strings in UTC-negative timezones', () => {
      expect(formatDate('2026-01-31', { locale: 'en', timeZone: 'America/New_York' })).toContain(
        'Jan 31, 2026',
      );
      expect(formatDate('2026-02-01', { locale: 'en', timeZone: 'America/New_York' })).toContain(
        'Feb 1, 2026',
      );
      expect(formatDate('2026-12-31', { locale: 'en', timeZone: 'America/New_York' })).toContain(
        'Dec 31, 2026',
      );
      expect(formatDate('2027-01-01', { locale: 'en', timeZone: 'America/New_York' })).toContain(
        'Jan 1, 2027',
      );
    });

    it('validates leap years and rejects impossible calendar dates', () => {
      expect(parseValidatedIsoDateOnly('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 });
      expect(parseValidatedIsoDateOnly('2028-02-29')).toEqual({ year: 2028, month: 2, day: 29 });
      expect(formatDate('2024-02-29', { locale: 'en', timeZone: 'America/New_York' })).toContain(
        'Feb 29, 2024',
      );

      for (const invalid of [
        '2026-02-30',
        '2025-02-29',
        '2026-04-31',
        '2026-13-01',
        '2026-00-10',
      ]) {
        expect(parseValidatedIsoDateOnly(invalid)).toBeNull();
        expect(() => formatDate(invalid, { locale: 'en', timeZone: 'Asia/Jakarta' })).toThrow(
          RangeError,
        );
      }
    });

    it('preserves timezone-aware formatting for full timestamp strings and Date objects', () => {
      // 2026-12-14T20:00:00Z is Dec 15 in Asia/Jakarta (UTC+7), Dec 14 in UTC & America/New_York (UTC-5)
      const isoTimestamp = '2026-12-14T20:00:00Z';
      expect(formatDate(isoTimestamp, { locale: 'en', timeZone: 'Asia/Jakarta' })).toContain(
        'Dec 15, 2026',
      );
      expect(formatDate(isoTimestamp, { locale: 'en', timeZone: 'UTC' })).toContain('Dec 14, 2026');
      expect(formatDate(isoTimestamp, { locale: 'en', timeZone: 'America/New_York' })).toContain(
        'Dec 14, 2026',
      );

      const dateObj = new Date(isoTimestamp);
      expect(formatDate(dateObj, { locale: 'en', timeZone: 'Asia/Jakarta' })).toContain(
        'Dec 15, 2026',
      );
      expect(formatDate(dateObj, { locale: 'en', timeZone: 'America/New_York' })).toContain(
        'Dec 14, 2026',
      );
    });
  });

  describe('Expired disposal contract schema validation', () => {
    it('rejects missing batch_id when reason_code is expired', () => {
      const res = createAndPostInventoryTransactionInputSchema.safeParse({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [{ product_id: VALID_PRODUCT_ID, entered_quantity: '2' }],
      });
      expect(res.success).toBe(false);
    });

    it('rejects reason_code=expired for non-stock_out transaction types', () => {
      for (const txType of ['adjustment', 'stock_in', 'opening_stock'] as const) {
        const res = createAndPostInventoryTransactionInputSchema.safeParse({
          transaction_type: txType,
          idempotency_key: VALID_IDEMPOTENCY_KEY,
          reason_code: 'expired',
          notes: 'Invalid reason on non-stock-out',
          items: [
            {
              product_id: VALID_PRODUCT_ID,
              entered_quantity: '2',
              movement_direction: txType === 'adjustment' ? -1 : 1,
              batch_id: VALID_BATCH_ID,
            },
          ],
        });
        expect(res.success).toBe(false);
      }
    });

    it('accepts valid stock_out expired disposal with explicit batch_id', () => {
      const res = createAndPostInventoryTransactionInputSchema.safeParse({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '2',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });
      expect(res.success).toBe(true);
    });
  });

  describe('Server Action authoritative expired disposal validation', () => {
    it('rejects expired disposal when product.tracks_expiry is false without invoking RPC', async () => {
      const supabase = createMockSupabase({
        products: [{ id: VALID_PRODUCT_ID, tracks_expiry: false, base_unit_id: VALID_UNIT_ID }],
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({ userId: 'owner-1', supabase });

      const res = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '2',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.messageKey).toBe('errors.expiredDisposalProductNotTracked');
      }
      expect(supabase.rpc).not.toHaveBeenCalled();
    });

    it('rejects expired disposal for current-day and future batches without invoking RPC', async () => {
      const todayInJakarta = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());

      // Current-day batch (expiring today)
      const supabaseToday = createMockSupabase({
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 10,
            stock_batches: { expiry_date: todayInJakarta },
          },
        ],
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabaseToday,
      });

      const resToday = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '2',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });
      expect(resToday.ok).toBe(false);
      if (!resToday.ok) {
        expect(resToday.messageKey).toBe('errors.expiredDisposalNotExpired');
      }
      expect(supabaseToday.rpc).not.toHaveBeenCalled();

      // Future batch
      const supabaseFuture = createMockSupabase({
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 10,
            stock_batches: { expiry_date: '2099-12-31' },
          },
        ],
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabaseFuture,
      });

      const resFuture = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '2',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });
      expect(resFuture.ok).toBe(false);
      if (!resFuture.ok) {
        expect(resFuture.messageKey).toBe('errors.expiredDisposalNotExpired');
      }
      expect(supabaseFuture.rpc).not.toHaveBeenCalled();
    });

    it('rejects expired disposal when requested quantity exceeds authoritative batch balance', async () => {
      const supabase = createMockSupabase({
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 3,
            stock_batches: { expiry_date: '2020-01-01' },
          },
        ],
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({ userId: 'owner-1', supabase });

      const res = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '5',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('INSUFFICIENT_STOCK');
      }
      expect(supabase.getIdempotencyLookupCount()).toBe(2);
      expect(supabase.rpc).not.toHaveBeenCalled();
    });

    it('closes concurrent TOCTOU race by re-checking idempotency_key when batch balance drops to zero or below requested qty', async () => {
      // Scenario 1: Initial lookup sees null, concurrent commit depletes batch to 0, re-check finds key -> RPC replay
      const supabaseZeroRace = createMockSupabase({
        existingTxSequence: [null, { id: 'tx-concurrent-zero' }],
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 0,
            stock_batches: { expiry_date: '2020-01-01' },
          },
        ],
        rpcResult: {
          data: {
            transaction_id: 'tx-concurrent-zero',
            transaction_number: 'TRX-OUT-20261214-000099',
            transaction_type: 'stock_out',
            posted_at: '2026-12-14T03:00:00Z',
            idempotent_replay: true,
          },
          error: null,
        },
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabaseZeroRace,
      });

      const resZeroRace = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '5',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });

      expect(resZeroRace.ok).toBe(true);
      if (resZeroRace.ok) {
        expect(resZeroRace.data.idempotent_replay).toBe(true);
      }
      expect(supabaseZeroRace.getIdempotencyLookupCount()).toBe(2);
      expect(supabaseZeroRace.rpc).toHaveBeenCalledWith(
        'rpc_create_and_post_inventory_transaction',
        expect.objectContaining({
          p_idempotency_key: VALID_IDEMPOTENCY_KEY,
          p_reason_code: 'expired',
        }),
      );

      // Scenario 2: Initial lookup sees null, concurrent partial disposal leaves 2 (< requested 3), re-check finds key -> RPC replay
      const supabasePartialRace = createMockSupabase({
        existingTxSequence: [null, { id: 'tx-concurrent-partial' }],
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 2,
            stock_batches: { expiry_date: '2020-01-01' },
          },
        ],
        rpcResult: {
          data: {
            transaction_id: 'tx-concurrent-partial',
            transaction_number: 'TRX-OUT-20261214-000100',
            transaction_type: 'stock_out',
            posted_at: '2026-12-14T03:01:00Z',
            idempotent_replay: true,
          },
          error: null,
        },
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabasePartialRace,
      });

      const resPartialRace = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '3',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });

      expect(resPartialRace.ok).toBe(true);
      if (resPartialRace.ok) {
        expect(resPartialRace.data.idempotent_replay).toBe(true);
      }
      expect(supabasePartialRace.getIdempotencyLookupCount()).toBe(2);
      expect(supabasePartialRace.rpc).toHaveBeenCalledTimes(1);
    });

    it('allows sequential partial disposal replay (5 -> dispose 3 -> retry 3 when remaining is 2) and maps same-key different-payload 23505 to IDEMPOTENCY_CONFLICT', async () => {
      // Initial partial disposal (3 of 5) succeeds
      const supabaseInitial = createMockSupabase({
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 5,
            stock_batches: { expiry_date: '2020-01-01' },
          },
        ],
        rpcResult: {
          data: {
            transaction_id: 'tx-partial-1',
            transaction_number: 'TRX-OUT-20261214-000201',
            transaction_type: 'stock_out',
            posted_at: '2026-12-14T03:10:00Z',
            idempotent_replay: false,
          },
          error: null,
        },
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabaseInitial,
      });

      const resInitial = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '3',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });
      expect(resInitial.ok).toBe(true);

      // Retry with same key & qty 3 while remaining balance is 2 (< 3)
      const supabasePartialReplay = createMockSupabase({
        existingTx: { id: 'tx-partial-1' },
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 2,
            stock_batches: { expiry_date: '2020-01-01' },
          },
        ],
        rpcResult: {
          data: {
            transaction_id: 'tx-partial-1',
            transaction_number: 'TRX-OUT-20261214-000201',
            transaction_type: 'stock_out',
            posted_at: '2026-12-14T03:10:00Z',
            idempotent_replay: true,
          },
          error: null,
        },
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabasePartialReplay,
      });

      const resPartialReplay = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '3',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });
      expect(resPartialReplay.ok).toBe(true);
      if (resPartialReplay.ok) {
        expect(resPartialReplay.data.idempotent_replay).toBe(true);
      }
      expect(supabasePartialReplay.rpc).toHaveBeenCalledTimes(1);

      // Same key with different payload -> RPC rejects with 23505 -> mapped to IDEMPOTENCY_CONFLICT
      const supabaseConflict = createMockSupabase({
        existingTx: { id: 'tx-partial-1' },
        rpcResult: {
          data: null,
          error: {
            code: '23505',
            message: 'Idempotency key has already been used with a different request payload.',
          },
        },
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabaseConflict,
      });

      const resConflict = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '2',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });
      expect(resConflict.ok).toBe(false);
      if (!resConflict.ok) {
        expect(resConflict.code).toBe('IDEMPOTENCY_CONFLICT');
        expect(resConflict.messageKey).toBe('errors.idempotencyConflict');
      }
      expect(supabaseConflict.rpc).toHaveBeenCalledTimes(1);
    });

    it('delegates valid expired disposal to RPC preserving idempotency key and supports idempotent replay', async () => {
      const supabaseValid = createMockSupabase({
        batches: [
          {
            batch_id: VALID_BATCH_ID,
            product_id: VALID_PRODUCT_ID,
            quantity_on_hand: 5,
            stock_batches: { expiry_date: '2020-01-01' },
          },
        ],
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabaseValid,
      });

      const resValid = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '5',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });

      expect(resValid.ok).toBe(true);
      expect(supabaseValid.rpc).toHaveBeenCalledWith(
        'rpc_create_and_post_inventory_transaction',
        expect.objectContaining({
          p_transaction_type: 'stock_out',
          p_idempotency_key: VALID_IDEMPOTENCY_KEY,
          p_reason_code: 'expired',
        }),
      );

      // Idempotent replay when transaction already exists in DB (even if batch balance is now 0)
      const supabaseReplay = createMockSupabase({
        existingTx: { id: 'tx-already-posted' },
        rpcResult: {
          data: {
            transaction_id: 'tx-already-posted',
            transaction_number: 'TRX-OUT-20261214-000001',
            transaction_type: 'stock_out',
            posted_at: '2026-12-14T03:00:00Z',
            idempotent_replay: true,
          },
          error: null,
        },
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        userId: 'owner-1',
        supabase: supabaseReplay,
      });

      const resReplay = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: VALID_IDEMPOTENCY_KEY,
        reason_code: 'expired',
        items: [
          {
            product_id: VALID_PRODUCT_ID,
            entered_quantity: '5',
            entered_unit_id: VALID_UNIT_ID,
            batch_id: VALID_BATCH_ID,
          },
        ],
      });
      expect(resReplay.ok).toBe(true);
      if (resReplay.ok) {
        expect(resReplay.data.idempotent_replay).toBe(true);
      }
      expect(supabaseReplay.rpc).toHaveBeenCalledTimes(1);
    });

    it('maps PostgreSQL RPC expired-disposal errors to distinct localized message keys', () => {
      expect(
        mapServerError({
          code: '22023',
          message:
            'reason_code=expired is only permitted for stock_out transactions (received adjustment).',
        }),
      ).toMatchObject({ ok: false, messageKey: 'errors.expiredDisposalStockOutOnly' });

      expect(
        mapServerError({
          code: '22023',
          message: 'Expired disposal requires an explicitly selected batch_id for item #1.',
        }),
      ).toMatchObject({ ok: false, messageKey: 'errors.expiredDisposalBatchRequired' });

      expect(
        mapServerError({
          code: '23514',
          message:
            'Expired disposal requires an expiry-tracked product (product SKU-1 does not track expiry).',
        }),
      ).toMatchObject({ ok: false, messageKey: 'errors.expiredDisposalProductNotTracked' });

      expect(
        mapServerError({
          code: '23514',
          message:
            'Batch B-TODAY (expiry 2026-12-14) is not expired as of 2026-12-14 and cannot be disposed with reason_code=expired.',
        }),
      ).toMatchObject({ ok: false, messageKey: 'errors.expiredDisposalNotExpired' });
    });
  });
});
