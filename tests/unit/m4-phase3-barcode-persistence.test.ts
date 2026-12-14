import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockRevalidatePath = vi.fn();
vi.mock('next/cache', () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

const mockRequireAuthenticatedOwner = vi.fn();
vi.mock('@/lib/security/owner', () => ({
  requireAuthenticatedOwner: (...args: unknown[]) => mockRequireAuthenticatedOwner(...args),
  AuthenticationRequiredError: class extends Error {},
  OwnerAuthorizationError: class extends Error {},
}));

vi.mock('@/lib/storage/images-server', () => ({
  uploadPrivateImage: vi.fn(),
  removePrivateImage: vi.fn(),
}));

import {
  addProductBarcodeAction,
  classifyLegacyBarcodeAction,
  createProductAction,
} from '@/lib/actions/products';

function buildProductFormData(overrides: Record<string, string> = {}): FormData {
  const fd = new FormData();
  fd.set('sku', overrides.sku ?? 'SKU-BC-1');
  fd.set('name', overrides.name ?? 'Produk Uji Barcode');
  fd.set('categoryId', overrides.categoryId ?? '');
  fd.set('baseUnitId', overrides.baseUnitId ?? '00000000-0000-4000-8000-000000000101');
  fd.set('description', overrides.description ?? '');
  fd.set('purchasePrice', overrides.purchasePrice ?? '1000');
  fd.set('sellingPrice', overrides.sellingPrice ?? '2000');
  fd.set('minStockLevel', overrides.minStockLevel ?? '0');
  fd.set('tracksExpiry', overrides.tracksExpiry ?? 'false');
  fd.set('primaryBarcode', overrides.primaryBarcode ?? '');
  fd.set('primaryBarcodeSymbology', overrides.primaryBarcodeSymbology ?? '');
  return fd;
}

describe('M4 Phase 3 — Server Action Barcode Identity Persistence & Validation', () => {
  const mockProductInsertSingle = vi.fn();
  const mockBarcodeInsert = vi.fn();
  const mockBarcodeInsertSingle = vi.fn();
  const mockBarcodeUpdateEq = vi.fn();
  const mockBarcodeUpdate = vi.fn();
  // Rows returned to the identity pre-check (`canonical_key = ?` and legacy alias lookups)
  let sameIdentityRows: unknown[] = [];
  let legacyAliasRows: unknown[] = [];
  let classifyRow: unknown = null;

  beforeEach(() => {
    vi.clearAllMocks();
    sameIdentityRows = [];
    legacyAliasRows = [];
    classifyRow = null;
    mockBarcodeUpdateEq.mockResolvedValue({ error: null });
    mockProductInsertSingle.mockResolvedValue({ data: { id: 'prod-new-1' }, error: null });
    mockBarcodeInsert.mockResolvedValue({ error: null });
    mockBarcodeInsertSingle.mockResolvedValue({ data: { id: 'bc-new-1' }, error: null });

    mockRequireAuthenticatedOwner.mockResolvedValue({
      userId: 'owner-1',
      supabase: {
        from: (table: string) => {
          if (table === 'products') {
            return {
              insert: () => ({
                select: () => ({
                  single: () => mockProductInsertSingle(),
                }),
              }),
            };
          }
          if (table === 'product_barcodes') {
            return {
              insert: (payload: unknown) => {
                mockBarcodeInsert(payload);
                return {
                  error: null,
                  select: () => ({
                    single: () => mockBarcodeInsertSingle(),
                  }),
                };
              },
              select: () => {
                let usesAliasLookup = false;
                const chain: Record<string, unknown> = {
                  eq: () => chain,
                  in: () => {
                    usesAliasLookup = true;
                    return chain;
                  },
                  neq: () => chain,
                  limit: () => chain,
                  single: () =>
                    Promise.resolve({
                      data: classifyRow,
                      error: classifyRow ? null : { code: 'PGRST116', message: 'not found' },
                    }),
                  then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
                    Promise.resolve({
                      data: usesAliasLookup ? legacyAliasRows : sameIdentityRows,
                      error: null,
                    }).then(resolve, reject),
                };
                return chain;
              },
              update: (payload: unknown) => {
                mockBarcodeUpdate(payload);
                const result = mockBarcodeUpdateEq();
                const chain: Record<string, unknown> = {
                  eq: () => chain,
                  then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
                    Promise.resolve(result).then(resolve, reject),
                };
                return chain;
              },
            };
          }
          throw new Error(`Unexpected table: ${table}`);
        },
      },
    });
  });

  it('rejects ambiguous 8-digit barcode without explicit symbology before hitting database', async () => {
    const res = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '01234565',
      isPrimary: true,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('VALIDATION_ERROR');
      expect(res.fieldErrors?.barcode).toContain('barcode.ambiguousSelectRequired');
    }
    expect(mockRequireAuthenticatedOwner).not.toHaveBeenCalled();
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
  });

  it('rejects GS1-128 (]C1) and invalid UPC-E check digits at the server action layer', async () => {
    const gs1Res = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: ']C101089912345678417270101',
      isPrimary: false,
    });
    expect(gs1Res.ok).toBe(false);
    if (!gs1Res.ok) {
      expect(gs1Res.fieldErrors?.barcode).toContain('errors.unsupportedBarcodeFormat');
    }

    const badUpcE = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '04252619',
      symbology: 'UPC_E',
      isPrimary: false,
    });
    expect(badUpcE.ok).toBe(false);
    if (!badUpcE.ok) {
      expect(badUpcE.fieldErrors?.barcode).toContain('barcode.errorInvalidCheckDigit');
    }
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
  });

  it('persists explicit symbology (EAN_8 vs UPC_E) and preserves leading zeros in product_barcodes', async () => {
    const ean8Res = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '01234565',
      symbology: 'EAN_8',
      isPrimary: false,
    });
    expect(ean8Res.ok).toBe(true);
    expect(mockBarcodeInsert).toHaveBeenLastCalledWith({
      product_id: '00000000-0000-4000-8000-000000000201',
      barcode: '01234565',
      symbology: 'EAN_8',
      is_primary: false,
    });

    const createRes = await createProductAction(
      buildProductFormData({
        primaryBarcode: '01234565',
        primaryBarcodeSymbology: 'UPC_E',
      }),
    );
    expect(createRes.ok).toBe(true);
    expect(mockBarcodeInsert).toHaveBeenLastCalledWith({
      product_id: 'prod-new-1',
      barcode: '01234565',
      symbology: 'UPC_E',
      is_primary: true,
    });
  });

  it('maps PostgreSQL canonical_key unique conflict (23505) to CONFLICT_DUPLICATE / errors.duplicateBarcode', async () => {
    mockBarcodeInsertSingle.mockResolvedValueOnce({
      data: null,
      error: {
        code: '23505',
        message:
          'duplicate key value violates unique constraint "uq_product_barcodes_canonical_key"',
      },
    });

    const res = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '012345000065',
      symbology: 'UPC_A',
      isPrimary: false,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('CONFLICT_DUPLICATE');
      expect(res.messageKey).toBe('errors.duplicateBarcode');
    }
  });

  it('requires an explicit symbology for numeric payloads that are valid under several symbologies', async () => {
    // 4006381333931 is a valid EAN-13 AND a valid numeric Code 128 payload: never guess.
    const res = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '4006381333931',
      isPrimary: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fieldErrors?.barcode).toContain('barcode.ambiguousSelectRequired');
    }
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
    expect(mockRequireAuthenticatedOwner).not.toHaveBeenCalled();
  });

  it('persists a numeric Code 128 payload as CODE_128 and an unambiguous label without a choice', async () => {
    const numeric = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '4006381333931',
      symbology: 'CODE_128',
      isPrimary: false,
    });
    expect(numeric.ok).toBe(true);
    expect(mockBarcodeInsert).toHaveBeenLastCalledWith({
      product_id: '00000000-0000-4000-8000-000000000201',
      barcode: '4006381333931',
      symbology: 'CODE_128',
      is_primary: false,
    });

    const label = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: 'ABC-123',
      isPrimary: false,
    });
    expect(label.ok).toBe(true);
    expect(mockBarcodeInsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ barcode: 'ABC-123', symbology: 'CODE_128' }),
    );
  });

  it('reports distinct causes: invalid length, invalid check digit, structure, AIM payload, and scanner/manual conflict', async () => {
    const productId = '00000000-0000-4000-8000-000000000201';
    const cases: Array<[Parameters<typeof addProductBarcodeAction>[0], string]> = [
      [
        { productId, barcode: '12345', symbology: 'EAN_13', isPrimary: false },
        'barcode.errorInvalidLength',
      ],
      [
        { productId, barcode: '4006381333932', symbology: 'EAN_13', isPrimary: false },
        'barcode.errorInvalidCheckDigit',
      ],
      [
        { productId, barcode: '01204530', symbology: 'UPC_E', isPrimary: false },
        'barcode.errorInvalidStructure',
      ],
      [{ productId, barcode: ']E001234565', isPrimary: false }, 'errors.invalidAimPayload'],
      [
        { productId, barcode: ']E401234565', symbology: 'UPC_E', isPrimary: false },
        'barcode.errorSymbologyConflict',
      ],
    ];
    for (const [input, expectedKey] of cases) {
      const res = await addProductBarcodeAction(input);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.fieldErrors?.barcode).toContain(expectedKey);
      }
    }
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
  });

  it('rejects a duplicate identity and a legacy-alias conflict before inserting, with distinct messages', async () => {
    sameIdentityRows = [{ id: 'existing-row' }];
    const duplicate = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '012345000065',
      symbology: 'UPC_A',
      isPrimary: false,
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.code).toBe('CONFLICT_DUPLICATE');
      expect(duplicate.messageKey).toBe('errors.duplicateBarcode');
    }

    sameIdentityRows = [];
    legacyAliasRows = [{ id: 'legacy-unknown-row' }];
    const legacy = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '0012345000065',
      symbology: 'EAN_13',
      isPrimary: false,
    });
    expect(legacy.ok).toBe(false);
    if (!legacy.ok) {
      expect(legacy.code).toBe('CONFLICT_DUPLICATE');
      expect(legacy.messageKey).toBe('errors.barcodeIdentityConflict');
    }
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
  });

  it('maps the database legacy-alias conflict (23505) to errors.barcodeIdentityConflict', async () => {
    mockBarcodeInsertSingle.mockResolvedValueOnce({
      data: null,
      error: {
        code: '23505',
        message: 'barcode identity conflicts with a legacy untyped barcode of another product',
      },
    });
    const res = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: '0012345000065',
      symbology: 'EAN_13',
      isPrimary: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.messageKey).toBe('errors.barcodeIdentityConflict');
    }
  });

  it('does not create an orphan product when the primary barcode identity conflicts', async () => {
    sameIdentityRows = [{ id: 'existing-row' }];
    const res = await createProductAction(
      buildProductFormData({
        primaryBarcode: '01234565',
        primaryBarcodeSymbology: 'EAN_8',
      }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.messageKey).toBe('errors.duplicateBarcode');
    }
    expect(mockProductInsertSingle).not.toHaveBeenCalled();
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
  });

  it('rejects product creation with an ambiguous numeric primary barcode and no symbology', async () => {
    const res = await createProductAction(
      buildProductFormData({ primaryBarcode: '4006381333931', primaryBarcodeSymbology: '' }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fieldErrors?.primaryBarcode).toContain('barcode.ambiguousSelectRequired');
    }
    expect(mockProductInsertSingle).not.toHaveBeenCalled();
  });

  it('persists an AIM ]E0 scan at FAMILY level (EAN_UPC) with the full 13-digit payload, never as a specific member', async () => {
    const productId = '00000000-0000-4000-8000-000000000201';
    const res = await addProductBarcodeAction({
      productId,
      barcode: ']E00036000291452', // UPC-A 036000291452 transmitted as 13 digits
      isPrimary: false,
    });
    expect(res.ok).toBe(true);
    expect(mockBarcodeInsert).toHaveBeenLastCalledWith({
      product_id: productId,
      barcode: '0036000291452',
      symbology: 'EAN_UPC',
      is_primary: false,
    });

    // The same family payload created together with a product keeps the family type as well
    const created = await createProductAction(
      buildProductFormData({ primaryBarcode: ']E00012345000065', primaryBarcodeSymbology: '' }),
    );
    expect(created.ok).toBe(true);
    expect(mockBarcodeInsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ barcode: '0012345000065', symbology: 'EAN_UPC' }),
    );
  });

  it('does not let a manual choice turn a ]E0 family scan into a specific member', async () => {
    const res = await addProductBarcodeAction({
      productId: '00000000-0000-4000-8000-000000000201',
      barcode: ']E00036000291452',
      symbology: 'UPC_A',
      isPrimary: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fieldErrors?.barcode).toContain('barcode.errorSymbologyConflict');
    }
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
  });

  it('rejects ]E0 payloads that are not exactly 13 digits and add-on identifiers, preserving nothing partially', async () => {
    const productId = '00000000-0000-4000-8000-000000000201';
    for (const [barcode, key] of [
      [']E0036000291452', 'errors.invalidAimPayload'],
      [']E0003600029145212345', 'errors.invalidAimPayload'],
      [']E3003600029145212345', 'errors.unsupportedBarcodeFormat'],
      [']E112', 'errors.unsupportedBarcodeFormat'],
      [']E212345', 'errors.unsupportedBarcodeFormat'],
    ] as const) {
      const res = await addProductBarcodeAction({ productId, barcode, isPrimary: false });
      expect(res.ok, barcode).toBe(false);
      if (!res.ok) expect(res.fieldErrors?.barcode, barcode).toContain(key);
    }
    expect(mockBarcodeInsert).not.toHaveBeenCalled();
  });

  describe('classifyLegacyBarcodeAction (explicit, never guessed)', () => {
    const BARCODE_ID = '00000000-0000-4000-8000-0000000000b1';

    it('requires an explicit supported symbology', async () => {
      const res = await classifyLegacyBarcodeAction({
        barcodeId: BARCODE_ID,
        symbology: '' as never,
      });
      expect(res.ok).toBe(false);
      expect(mockBarcodeUpdate).not.toHaveBeenCalled();
    });

    it('classifies an UNKNOWN legacy row with the chosen symbology and preserves its payload', async () => {
      classifyRow = {
        id: BARCODE_ID,
        product_id: 'p1',
        barcode: '4006381333931',
        symbology: 'UNKNOWN',
      };
      const res = await classifyLegacyBarcodeAction({
        barcodeId: BARCODE_ID,
        symbology: 'CODE_128',
      });
      expect(res.ok).toBe(true);
      // Only the symbology column is written; the payload and leading zeros are untouched.
      expect(mockBarcodeUpdate).toHaveBeenCalledWith({ symbology: 'CODE_128' });
    });

    it('refuses to reclassify an already typed identity', async () => {
      classifyRow = { id: BARCODE_ID, product_id: 'p1', barcode: '01234565', symbology: 'EAN_8' };
      const res = await classifyLegacyBarcodeAction({
        barcodeId: BARCODE_ID,
        symbology: 'UPC_E',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.fieldErrors?.symbology).toContain('barcode.alreadyClassified');
      }
      expect(mockBarcodeUpdate).not.toHaveBeenCalled();
    });

    it('rejects a symbology the stored payload cannot satisfy', async () => {
      classifyRow = {
        id: BARCODE_ID,
        product_id: 'p1',
        barcode: '00077588853',
        symbology: 'UNKNOWN',
      };
      const res = await classifyLegacyBarcodeAction({
        barcodeId: BARCODE_ID,
        symbology: 'EAN_13',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.fieldErrors?.symbology).toContain('barcode.errorInvalidLength');
      }
      expect(mockBarcodeUpdate).not.toHaveBeenCalled();
    });

    it('reports an identity conflict instead of silently choosing a record', async () => {
      classifyRow = {
        id: BARCODE_ID,
        product_id: 'p1',
        barcode: '4006381333931',
        symbology: 'UNKNOWN',
      };
      sameIdentityRows = [{ id: 'another-row' }];
      const res = await classifyLegacyBarcodeAction({
        barcodeId: BARCODE_ID,
        symbology: 'EAN_13',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.messageKey).toBe('errors.duplicateBarcode');
      }
      expect(mockBarcodeUpdate).not.toHaveBeenCalled();
    });
  });
});
