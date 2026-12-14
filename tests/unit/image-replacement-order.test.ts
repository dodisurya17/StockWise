import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const mockRequireOwner = vi.fn();
vi.mock('@/lib/security/owner', () => ({
  AuthenticationRequiredError: class extends Error {},
  OwnerAuthorizationError: class extends Error {},
  requireAuthenticatedOwner: (...args: unknown[]) => mockRequireOwner(...args),
}));

const mockUploadPrivateImage = vi.fn();
const mockRemovePrivateImage = vi.fn();
vi.mock('@/lib/storage/images-server', () => ({
  uploadPrivateImage: (...args: unknown[]) => mockUploadPrivateImage(...args),
  removePrivateImage: (...args: unknown[]) => mockRemovePrivateImage(...args),
}));

import { saveOnboardingStep1Action } from '@/lib/actions/onboarding';
import { createProductAction, updateProductAction } from '@/lib/actions/products';
import { updateBusinessProfileAction } from '@/lib/actions/settings';

const UNIT_ID = '00000000-0000-4000-8000-000000000101';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000999';

function createMockSupabase(options: {
  currentImagePath: string | null;
  updateError?: { code: string; message: string } | null;
  updateThrows?: Error;
  insertError?: { code: string; message: string } | null;
  insertThrows?: Error;
  onUpdate?: () => void;
  onInsert?: () => void;
}) {
  return {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          single: vi.fn().mockResolvedValue({
            data: {
              image_path: options.currentImagePath,
              logo_path: options.currentImagePath,
              onboarding_step: 1,
            },
            error: null,
          }),
        })),
      })),
      insert: vi.fn(() => ({
        select: vi.fn(() => ({
          single: vi.fn().mockImplementation(async () => {
            options.onInsert?.();
            if (options.insertThrows) {
              throw options.insertThrows;
            }
            if (options.insertError) {
              return { data: null, error: options.insertError };
            }
            return { data: { id: PRODUCT_ID }, error: null };
          }),
        })),
      })),
      update: vi.fn(() => ({
        eq: vi.fn().mockImplementation(async () => {
          options.onUpdate?.();
          if (options.updateThrows) {
            throw options.updateThrows;
          }
          return { error: options.updateError ?? null };
        }),
      })),
    })),
  };
}

function buildProductFormData(extra?: { image?: File; removeImage?: boolean }) {
  const fd = new FormData();
  fd.set('sku', 'SKU-001');
  fd.set('name', 'Produk Uji');
  fd.set('categoryId', '');
  fd.set('baseUnitId', UNIT_ID);
  fd.set('description', '');
  fd.set('purchasePrice', '1000');
  fd.set('sellingPrice', '1500');
  fd.set('minStockLevel', '5');
  fd.set('tracksExpiry', 'false');
  fd.set('primaryBarcode', '');
  if (extra?.removeImage) fd.set('removeImage', 'true');
  if (extra?.image) fd.set('image', extra.image);
  return fd;
}

function buildBusinessFormData(extra?: { logo?: File; removeLogo?: boolean }) {
  const fd = new FormData();
  fd.set('businessName', 'Toko Uji');
  fd.set('businessType', 'retail');
  fd.set('phone', '');
  fd.set('email', '');
  fd.set('address', '');
  if (extra?.removeLogo) fd.set('removeLogo', 'true');
  if (extra?.logo) fd.set('logo', extra.logo);
  return fd;
}

describe('M3 Polish #1 — Image replacement ordering (DB update before deleting old media)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRemovePrivateImage.mockResolvedValue(undefined);
  });

  it('updateProductAction commits DB update before removing old image and cleans up new image on DB failure', async () => {
    const callOrder: string[] = [];
    const newFile = new File(['fake-png'], 'new.png', { type: 'image/png' });

    mockUploadPrivateImage.mockImplementation(async () => {
      callOrder.push('upload');
      return { path: 'products/new-image.png' };
    });
    mockRemovePrivateImage.mockImplementation(async (_sb, _bucket, path: string) => {
      callOrder.push(`remove:${path}`);
    });

    // Success case: upload -> db.update -> remove(old)
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'products/old-image.png',
        updateError: null,
        onUpdate: () => callOrder.push('db.update'),
      }),
    });

    const okRes = await updateProductAction(PRODUCT_ID, buildProductFormData({ image: newFile }));
    expect(okRes.ok).toBe(true);
    expect(callOrder).toEqual(['upload', 'db.update', 'remove:products/old-image.png']);

    // Failure case: upload -> db.update (fails) -> remove(new), old image preserved
    callOrder.length = 0;
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'products/old-image.png',
        updateError: { code: '23505', message: 'duplicate key sku' },
        onUpdate: () => callOrder.push('db.update'),
      }),
    });

    const errRes = await updateProductAction(PRODUCT_ID, buildProductFormData({ image: newFile }));
    expect(errRes.ok).toBe(false);
    expect(callOrder).toEqual(['upload', 'db.update', 'remove:products/new-image.png']);
  });

  it('updateBusinessProfileAction preserves old logo if DB update fails on replacement or removal', async () => {
    const callOrder: string[] = [];
    const newLogo = new File(['fake-png'], 'logo.png', { type: 'image/png' });

    mockUploadPrivateImage.mockImplementation(async () => {
      callOrder.push('upload');
      return { path: 'logo/new-logo.png' };
    });
    mockRemovePrivateImage.mockImplementation(async (_sb, _bucket, path: string) => {
      callOrder.push(`remove:${path}`);
    });

    // DB fails on replacement -> remove new logo only, keep old logo
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'logo/old-logo.png',
        updateError: { code: '55P03', message: 'Maintenance lock active' },
        onUpdate: () => callOrder.push('db.update'),
      }),
    });

    const replaceErr = await updateBusinessProfileAction(buildBusinessFormData({ logo: newLogo }));
    expect(replaceErr.ok).toBe(false);
    expect(callOrder).toEqual(['upload', 'db.update', 'remove:logo/new-logo.png']);

    // DB fails on removeLogo -> do NOT delete old logo
    callOrder.length = 0;
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'logo/old-logo.png',
        updateError: { code: '55P03', message: 'Maintenance lock active' },
        onUpdate: () => callOrder.push('db.update'),
      }),
    });

    const removeErr = await updateBusinessProfileAction(
      buildBusinessFormData({ removeLogo: true }),
    );
    expect(removeErr.ok).toBe(false);
    expect(callOrder).toEqual(['db.update']);
  });

  it('saveOnboardingStep1Action updates DB before deleting previous logo', async () => {
    const callOrder: string[] = [];
    const newLogo = new File(['fake-png'], 'step1.png', { type: 'image/png' });

    mockUploadPrivateImage.mockImplementation(async () => {
      callOrder.push('upload');
      return { path: 'logo/step1-new.png' };
    });
    mockRemovePrivateImage.mockImplementation(async (_sb, _bucket, path: string) => {
      callOrder.push(`remove:${path}`);
    });

    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'logo/step1-old.png',
        updateError: null,
        onUpdate: () => callOrder.push('db.update'),
      }),
    });

    const okRes = await saveOnboardingStep1Action(buildBusinessFormData({ logo: newLogo }));
    expect(okRes.ok).toBe(true);
    expect(callOrder).toEqual(['upload', 'db.update', 'remove:logo/step1-old.png']);
  });

  it('cleans up newly uploaded orphan image on thrown transport exceptions across updateProduct, updateBusinessProfile, and saveOnboardingStep1 without touching old media or masking errors', async () => {
    const callOrder: string[] = [];
    const newFile = new File(['fake-png'], 'transport.png', { type: 'image/png' });

    mockUploadPrivateImage.mockImplementation(async () => {
      callOrder.push('upload');
      return { path: 'uploads/new-orphan.png' };
    });
    mockRemovePrivateImage.mockImplementation(async (_sb, _bucket, path: string) => {
      callOrder.push(`remove:${path}`);
      throw new Error('Storage delete timeout');
    });

    // 1. updateProductAction throws transport exception + cleanup rejects
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'products/old-safe.png',
        updateThrows: new Error('Network reset'),
        onUpdate: () => callOrder.push('db.update'),
      }),
    });
    const prodRes = await updateProductAction(PRODUCT_ID, buildProductFormData({ image: newFile }));
    expect(prodRes).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
    expect(callOrder).toEqual(['upload', 'db.update', 'remove:uploads/new-orphan.png']);

    // 2. updateBusinessProfileAction throws transport exception + cleanup rejects
    callOrder.length = 0;
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'logo/old-safe.png',
        updateThrows: new Error('Network reset'),
        onUpdate: () => callOrder.push('db.update'),
      }),
    });
    const bizRes = await updateBusinessProfileAction(buildBusinessFormData({ logo: newFile }));
    expect(bizRes).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
    expect(callOrder).toEqual(['upload', 'db.update', 'remove:uploads/new-orphan.png']);

    // 3. saveOnboardingStep1Action throws transport exception + cleanup rejects
    callOrder.length = 0;
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: 'logo/old-onboarding.png',
        updateThrows: new Error('Network reset'),
        onUpdate: () => callOrder.push('db.update'),
      }),
    });
    const onboardRes = await saveOnboardingStep1Action(buildBusinessFormData({ logo: newFile }));
    expect(onboardRes).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
    expect(callOrder).toEqual(['upload', 'db.update', 'remove:uploads/new-orphan.png']);
  });

  it('createProductAction cleans up uploaded image safely on DB error or thrown exception even when cleanup rejects', async () => {
    const callOrder: string[] = [];
    const newFile = new File(['fake-png'], 'create.png', { type: 'image/png' });

    mockUploadPrivateImage.mockImplementation(async () => {
      callOrder.push('upload');
      return { path: 'products/created-orphan.png' };
    });
    mockRemovePrivateImage.mockImplementation(async (_sb, _bucket, path: string) => {
      callOrder.push(`remove:${path}`);
      throw new Error('Cleanup failed');
    });

    // DB returns duplicate SKU error; cleanup rejection must NOT mask CONFLICT_DUPLICATE
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: null,
        insertError: { code: '23505', message: 'duplicate key sku' },
        onInsert: () => callOrder.push('db.insert'),
      }),
    });
    const dupRes = await createProductAction(buildProductFormData({ image: newFile }));
    expect(dupRes).toMatchObject({
      ok: false,
      code: 'CONFLICT_DUPLICATE',
      messageKey: 'errors.duplicateSku',
    });
    expect(callOrder).toEqual(['upload', 'db.insert', 'remove:products/created-orphan.png']);

    // DB insert throws transport exception; cleanup runs and rejection does not crash action
    callOrder.length = 0;
    mockRequireOwner.mockResolvedValueOnce({
      supabase: createMockSupabase({
        currentImagePath: null,
        insertThrows: new Error('Transport error'),
        onInsert: () => callOrder.push('db.insert'),
      }),
    });
    const throwRes = await createProductAction(buildProductFormData({ image: newFile }));
    expect(throwRes).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
    expect(callOrder).toEqual(['upload', 'db.insert', 'remove:products/created-orphan.png']);
  });
});
