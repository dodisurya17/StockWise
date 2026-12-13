import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { mapServerError } from '@/lib/actions/error-mapper';
import { AuthenticationRequiredError, OwnerAuthorizationError } from '@/lib/security/owner';

describe('mapServerError', () => {
  it('maps auth and owner errors cleanly', () => {
    const unauth = mapServerError(new AuthenticationRequiredError());
    expect(unauth).toEqual({
      ok: false,
      code: 'UNAUTHENTICATED',
      messageKey: 'errors.unauthenticated',
    });

    const forbidden = mapServerError(new OwnerAuthorizationError());
    expect(forbidden).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      messageKey: 'errors.forbidden',
    });
  });

  it('maps PostgreSQL maintenance, version conflict, and business invariant SQLSTATEs without leaking SQL', () => {
    expect(mapServerError({ code: '55P03', message: 'Maintenance lock active' })).toMatchObject({
      ok: false,
      code: 'MAINTENANCE_ACTIVE',
      messageKey: 'errors.maintenanceActive',
    });

    expect(
      mapServerError({ code: '40001', message: 'Stock count balance version mismatch' }),
    ).toMatchObject({
      ok: false,
      code: 'STOCK_COUNT_VERSION_CONFLICT',
      messageKey: 'errors.stockCountVersionConflict',
    });

    expect(
      mapServerError({ code: '23514', message: 'Insufficient stock for product xyz' }),
    ).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_STOCK',
      messageKey: 'errors.insufficientStock',
    });

    expect(
      mapServerError({
        code: '23514',
        message:
          'Cannot deactivate or delete the unit currently selected as the default business unit',
      }),
    ).toMatchObject({
      ok: false,
      code: 'DEFAULT_UNIT_PROTECTED',
      messageKey: 'errors.defaultUnitProtected',
    });

    expect(
      mapServerError({
        code: '23505',
        message: 'duplicate key value violates unique constraint uq_products_sku_ci',
      }),
    ).toMatchObject({
      ok: false,
      code: 'CONFLICT_DUPLICATE',
      messageKey: 'errors.duplicateSku',
      fieldErrors: { sku: ['errors.duplicateSku'] },
    });

    const unknown = mapServerError({ code: 'XX000', message: 'SELECT * FROM secret_table' });
    expect(unknown).toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
      messageKey: 'errors.internal',
    });
    expect(JSON.stringify(unknown)).not.toContain('secret_table');
  });
});
