import { describe, expect, it } from 'vitest';
import {
  calculateMovingWeightedAverage,
  convertToBaseQuantity,
  createAndPostInventoryTransactionInputSchema,
  evaluateExpiryStatus,
  evaluateReconciliation,
  evaluateStockAvailability,
  planFefoAllocations,
  setFeatureEnabledInputSchema,
} from '@/lib/inventory';

describe('inventory domain calculations — unit conversion', () => {
  it('converts compatible count units accurately (2 boxes * 24 pcs = 48 pcs)', () => {
    const result = convertToBaseQuantity({
      enteredQuantity: '2',
      conversionFactor: '24',
      enteredUnitAllowsDecimal: false,
      enteredUnitDimension: 'count',
      baseUnitDimension: 'count',
    });

    expect(result).toEqual({
      enteredQuantity: '2.0000',
      conversionFactor: '24.000000',
      baseQuantity: '48.0000',
    });
  });

  it('converts decimal mass units with exact fixed-point precision (1.25 kg -> 1250 g)', () => {
    const result = convertToBaseQuantity({
      enteredQuantity: '1.25',
      conversionFactor: '1000',
      enteredUnitAllowsDecimal: true,
      enteredUnitDimension: 'mass',
      baseUnitDimension: 'mass',
    });

    expect(result.baseQuantity).toBe('1250.0000');
  });

  it('rejects incompatible dimensions and disallowed decimals', () => {
    expect(() =>
      convertToBaseQuantity({
        enteredQuantity: '1',
        conversionFactor: '1000',
        enteredUnitAllowsDecimal: true,
        enteredUnitDimension: 'mass',
        baseUnitDimension: 'count',
      }),
    ).toThrow(/Incompatible unit dimensions/i);

    expect(() =>
      convertToBaseQuantity({
        enteredQuantity: '1.5',
        conversionFactor: '24',
        enteredUnitAllowsDecimal: false,
        enteredUnitDimension: 'count',
        baseUnitDimension: 'count',
      }),
    ).toThrow(/Decimal quantities are not permitted/i);
  });
});

describe('inventory domain calculations — moving weighted average cost', () => {
  it('computes exact moving weighted average across multiple receipts and outgoing stock', () => {
    const firstIn = calculateMovingWeightedAverage({
      currentQuantity: '0',
      currentAverageCost: '0',
      currentTotalValue: '0',
      movementDirection: 1,
      baseQuantity: '10',
      incomingUnitCost: '1000',
    });
    expect(firstIn).toEqual({
      newQuantity: '10.0000',
      newAverageCost: '1000.0000',
      newTotalValue: '10000.0000',
      unitCostSnapshot: '1000.0000',
      valueDelta: '10000.0000',
    });

    const secondIn = calculateMovingWeightedAverage({
      currentQuantity: firstIn.newQuantity,
      currentAverageCost: firstIn.newAverageCost,
      currentTotalValue: firstIn.newTotalValue,
      movementDirection: 1,
      baseQuantity: '20',
      incomingUnitCost: '1300',
    });
    expect(secondIn).toEqual({
      newQuantity: '30.0000',
      newAverageCost: '1200.0000',
      newTotalValue: '36000.0000',
      unitCostSnapshot: '1300.0000',
      valueDelta: '26000.0000',
    });

    const partialOut = calculateMovingWeightedAverage({
      currentQuantity: secondIn.newQuantity,
      currentAverageCost: secondIn.newAverageCost,
      currentTotalValue: secondIn.newTotalValue,
      movementDirection: -1,
      baseQuantity: '5',
    });
    expect(partialOut).toEqual({
      newQuantity: '25.0000',
      newAverageCost: '1200.0000',
      newTotalValue: '30000.0000',
      unitCostSnapshot: '1200.0000',
      valueDelta: '-6000.0000',
    });
  });

  it('applies deterministic zero-balance policy and absorbs rounding dust', () => {
    // 3 units at total value 10.0000 => avg 3.3333; out 1 leaves 6.6667; out 2 absorbs 6.6667 cleanly to 0
    const outOne = calculateMovingWeightedAverage({
      currentQuantity: '3',
      currentAverageCost: '3.3333',
      currentTotalValue: '10',
      movementDirection: -1,
      baseQuantity: '1',
    });
    expect(outOne.newTotalValue).toBe('6.6667');
    expect(outOne.newAverageCost).toBe('3.3333');

    const outRemaining = calculateMovingWeightedAverage({
      currentQuantity: outOne.newQuantity,
      currentAverageCost: outOne.newAverageCost,
      currentTotalValue: outOne.newTotalValue,
      movementDirection: -1,
      baseQuantity: '2',
    });
    expect(outRemaining).toEqual({
      newQuantity: '0.0000',
      newAverageCost: '0.0000',
      newTotalValue: '0.0000',
      unitCostSnapshot: '3.3333',
      valueDelta: '-6.6667',
    });
  });

  it('reuses existing average cost for positive adjustment and rejects missing cost at zero avg', () => {
    const reused = calculateMovingWeightedAverage({
      currentQuantity: '10',
      currentAverageCost: '2500',
      currentTotalValue: '25000',
      movementDirection: 1,
      baseQuantity: '2',
    });
    expect(reused.unitCostSnapshot).toBe('2500.0000');
    expect(reused.newQuantity).toBe('12.0000');
    expect(reused.newTotalValue).toBe('30000.0000');

    expect(() =>
      calculateMovingWeightedAverage({
        currentQuantity: '0',
        currentAverageCost: '0',
        currentTotalValue: '0',
        movementDirection: 1,
        baseQuantity: '2',
      }),
    ).toThrow(/Explicit unit cost is required/i);
  });

  it('rejects outgoing quantity exceeding available stock', () => {
    expect(() =>
      calculateMovingWeightedAverage({
        currentQuantity: '5',
        currentAverageCost: '1000',
        currentTotalValue: '5000',
        movementDirection: -1,
        baseQuantity: '5.0001',
      }),
    ).toThrow(/Insufficient stock/i);
  });
});

describe('inventory domain calculations — FEFO allocation & expiry', () => {
  const batches = [
    {
      batchId: '00000000-0000-4000-8000-000000000001',
      batchNumber: 'B-EXPIRED',
      expiryDate: '2026-12-01',
      receivedAt: '2026-11-01T08:00:00Z',
      quantityOnHand: '10',
    },
    {
      batchId: '00000000-0000-4000-8000-000000000003',
      batchNumber: 'B-DEC20-LATE',
      expiryDate: '2026-12-20',
      receivedAt: '2026-11-15T08:00:00Z',
      quantityOnHand: '6',
    },
    {
      batchId: '00000000-0000-4000-8000-000000000002',
      batchNumber: 'B-DEC20-EARLY',
      expiryDate: '2026-12-20',
      receivedAt: '2026-11-10T08:00:00Z',
      quantityOnHand: '4',
    },
    {
      batchId: '00000000-0000-4000-8000-000000000004',
      batchNumber: 'B-JAN10',
      expiryDate: '2027-01-10',
      receivedAt: '2026-11-20T08:00:00Z',
      quantityOnHand: '15',
    },
  ];

  it('excludes expired batches on normal sale and breaks ties by receivedAt then batchId', () => {
    const plan = planFefoAllocations({
      batches,
      requestedBaseQuantity: '12',
      businessDate: '2026-12-13',
      reasonCode: 'sale',
    });

    expect(plan).toEqual([
      {
        batchId: '00000000-0000-4000-8000-000000000002',
        batchNumber: 'B-DEC20-EARLY',
        expiryDate: '2026-12-20',
        allocatedQuantity: '4.0000',
        isExpired: false,
      },
      {
        batchId: '00000000-0000-4000-8000-000000000003',
        batchNumber: 'B-DEC20-LATE',
        expiryDate: '2026-12-20',
        allocatedQuantity: '6.0000',
        isExpired: false,
      },
      {
        batchId: '00000000-0000-4000-8000-000000000004',
        batchNumber: 'B-JAN10',
        expiryDate: '2027-01-10',
        allocatedQuantity: '2.0000',
        isExpired: false,
      },
    ]);
  });

  it('allows expired batches when reasonCode is expired disposal', () => {
    const plan = planFefoAllocations({
      batches,
      requestedBaseQuantity: '8',
      businessDate: '2026-12-13',
      reasonCode: 'expired',
    });

    expect(plan).toEqual([
      {
        batchId: '00000000-0000-4000-8000-000000000001',
        batchNumber: 'B-EXPIRED',
        expiryDate: '2026-12-01',
        allocatedQuantity: '8.0000',
        isExpired: true,
      },
    ]);
  });

  it('rejects FEFO plan when non-expired eligible stock is insufficient', () => {
    expect(() =>
      planFefoAllocations({
        batches,
        requestedBaseQuantity: '26', // eligible non-expired = 4 + 6 + 15 = 25
        businessDate: '2026-12-13',
        reasonCode: 'sale',
      }),
    ).toThrow(/Insufficient eligible batch stock/i);
  });

  it('evaluates expiry thresholds accurately against business date', () => {
    expect(evaluateExpiryStatus({ expiryDate: '2026-12-12', businessDate: '2026-12-13' })).toEqual({
      level: 'expired',
      daysUntilExpiry: -1,
      matchedThresholdDays: null,
    });

    expect(evaluateExpiryStatus({ expiryDate: '2026-12-14', businessDate: '2026-12-13' })).toEqual({
      level: 'expiring_soon',
      daysUntilExpiry: 1,
      matchedThresholdDays: 1,
    });

    expect(evaluateExpiryStatus({ expiryDate: '2026-12-25', businessDate: '2026-12-13' })).toEqual({
      level: 'expiring_soon',
      daysUntilExpiry: 12,
      matchedThresholdDays: 14,
    });

    expect(evaluateExpiryStatus({ expiryDate: '2027-02-01', businessDate: '2026-12-13' })).toEqual({
      level: 'ok',
      daysUntilExpiry: 50,
      matchedThresholdDays: null,
    });
  });
});

describe('inventory domain calculations — availability, reconciliation & RPC contracts', () => {
  it('classifies out_of_stock, low_stock, and in_stock accurately', () => {
    expect(evaluateStockAvailability({ quantityOnHand: '0', minStockLevel: '5' }).status).toBe(
      'out_of_stock',
    );
    expect(evaluateStockAvailability({ quantityOnHand: '5', minStockLevel: '5' }).status).toBe(
      'low_stock',
    );
    expect(
      evaluateStockAvailability({
        quantityOnHand: '12',
        minStockLevel: '5',
        requestedBaseQuantity: '15',
      }),
    ).toEqual({
      status: 'in_stock',
      quantityOnHand: '12.0000',
      minStockLevel: '5.0000',
      isSufficientForRequest: false,
      shortfall: '3.0000',
    });
  });

  it('reconciles consistent balances and reports ledger/batch discrepancies', () => {
    const clean = evaluateReconciliation({
      tracksExpiry: true,
      balanceQuantity: '15',
      balanceAverageCost: '1200',
      balanceTotalValue: '18000',
      movements: [
        { batchId: 'b1', quantityDelta: '10', valueDelta: '10000' },
        { batchId: 'b2', quantityDelta: '10', valueDelta: '14000' },
        { batchId: 'b1', quantityDelta: '-5', valueDelta: '-6000' },
      ],
      batchBalances: [
        { batchId: 'b1', quantityOnHand: '5' },
        { batchId: 'b2', quantityOnHand: '10' },
      ],
    });
    expect(clean.isConsistent).toBe(true);
    expect(clean.discrepancies).toEqual([]);

    const drifted = evaluateReconciliation({
      tracksExpiry: true,
      balanceQuantity: '14',
      balanceAverageCost: '1200',
      balanceTotalValue: '17000',
      movements: [
        { batchId: 'b1', quantityDelta: '10', valueDelta: '10000' },
        { batchId: 'b2', quantityDelta: '5', valueDelta: '6000' },
      ],
      batchBalances: [
        { batchId: 'b1', quantityOnHand: '10' },
        { batchId: 'b2', quantityOnHand: '4' },
      ],
    });
    expect(drifted.isConsistent).toBe(false);
    expect(drifted.discrepancies.length).toBeGreaterThanOrEqual(3);
  });

  it('validates RPC contracts via Zod and rejects Coming Soon feature keys', () => {
    const validStockOut = createAndPostInventoryTransactionInputSchema.safeParse({
      transaction_type: 'stock_out',
      idempotency_key: '11111111-1111-4111-8111-111111111111',
      reason_code: 'sale',
      items: [
        {
          product_id: '22222222-2222-4222-8222-222222222222',
          entered_quantity: '2',
        },
      ],
    });
    expect(validStockOut.success).toBe(true);

    const invalidAdjustment = createAndPostInventoryTransactionInputSchema.safeParse({
      transaction_type: 'adjustment',
      idempotency_key: '11111111-1111-4111-8111-111111111111',
      reason_code: 'damaged',
      items: [
        {
          product_id: '22222222-2222-4222-8222-222222222222',
          entered_quantity: '1',
        },
      ],
    });
    expect(invalidAdjustment.success).toBe(false);

    expect(
      setFeatureEnabledInputSchema.safeParse({
        feature_key: 'pos_sales',
        enabled: true,
      }).success,
    ).toBe(false);
  });
});
