import {
  type DecimalInput,
  divideScaled,
  formatScaledDecimal,
  isWholeScaledQuantity,
  multiplyScaled,
  parseScaledDecimal,
} from './decimal';

export type UnitDimension = 'count' | 'mass' | 'volume' | 'length' | 'area' | 'other';

export type StockOutReasonCode =
  'sale' | 'internal_usage' | 'damaged' | 'expired' | 'lost' | 'other';

export interface UnitConversionInput {
  enteredQuantity: DecimalInput;
  conversionFactor: DecimalInput;
  enteredUnitAllowsDecimal: boolean;
  enteredUnitDimension: UnitDimension;
  baseUnitDimension: UnitDimension;
}

export interface UnitConversionResult {
  enteredQuantity: string;
  conversionFactor: string;
  baseQuantity: string;
}

/**
 * Pure domain calculation mirroring PostgreSQL unit conversion rules (Master Spec D3).
 * Authoritative enforcement occurs inside PostgreSQL RPCs.
 */
export function convertToBaseQuantity(input: UnitConversionInput): UnitConversionResult {
  if (input.enteredUnitDimension !== input.baseUnitDimension) {
    throw new Error(
      `Incompatible unit dimensions: cannot convert ${input.enteredUnitDimension} to ${input.baseUnitDimension}.`,
    );
  }

  const enteredScaled = parseScaledDecimal(input.enteredQuantity, 4);
  const factorScaled = parseScaledDecimal(input.conversionFactor, 6);

  if (enteredScaled <= 0n) {
    throw new Error('Entered quantity must be greater than zero.');
  }
  if (factorScaled <= 0n) {
    throw new Error('Conversion factor must be greater than zero.');
  }
  if (!input.enteredUnitAllowsDecimal && !isWholeScaledQuantity(enteredScaled, 4)) {
    throw new Error('Decimal quantities are not permitted for this unit.');
  }

  const baseScaled = multiplyScaled(enteredScaled, 4, factorScaled, 6, 4);
  if (baseScaled <= 0n) {
    throw new Error('Converted base quantity must be greater than zero.');
  }

  return {
    enteredQuantity: formatScaledDecimal(enteredScaled, 4),
    conversionFactor: formatScaledDecimal(factorScaled, 6),
    baseQuantity: formatScaledDecimal(baseScaled, 4),
  };
}

export interface WeightedAverageInput {
  currentQuantity: DecimalInput;
  currentAverageCost: DecimalInput;
  currentTotalValue: DecimalInput;
  movementDirection: 1 | -1;
  baseQuantity: DecimalInput;
  incomingUnitCost?: DecimalInput | null;
}

export interface WeightedAverageResult {
  newQuantity: string;
  newAverageCost: string;
  newTotalValue: string;
  unitCostSnapshot: string;
  valueDelta: string;
}

/**
 * Pure moving weighted average calculation matching Master Spec D6 and the
 * PostgreSQL transaction engine zero-balance policy.
 */
export function calculateMovingWeightedAverage(input: WeightedAverageInput): WeightedAverageResult {
  const oldQty = parseScaledDecimal(input.currentQuantity, 4);
  const oldAvg = parseScaledDecimal(input.currentAverageCost, 4);
  const oldVal = parseScaledDecimal(input.currentTotalValue, 4);
  const deltaQty = parseScaledDecimal(input.baseQuantity, 4);

  if (oldQty < 0n || oldAvg < 0n || oldVal < 0n) {
    throw new Error('Current balance values cannot be negative.');
  }
  if (deltaQty <= 0n) {
    throw new Error('Base quantity must be greater than zero.');
  }

  if (input.movementDirection === 1) {
    let unitCost: bigint;
    if (input.incomingUnitCost !== undefined && input.incomingUnitCost !== null) {
      unitCost = parseScaledDecimal(input.incomingUnitCost, 4);
      if (unitCost < 0n) {
        throw new Error('Incoming unit cost cannot be negative.');
      }
    } else if (oldAvg > 0n) {
      unitCost = oldAvg;
    } else {
      throw new Error(
        'Explicit unit cost is required for incoming stock when no existing average cost exists.',
      );
    }

    const incomingValue = multiplyScaled(deltaQty, 4, unitCost, 4, 4);
    const newQty = oldQty + deltaQty;
    const newVal = oldVal + incomingValue;
    const newAvg = divideScaled(newVal, 4, newQty, 4, 4);

    return {
      newQuantity: formatScaledDecimal(newQty, 4),
      newAverageCost: formatScaledDecimal(newAvg, 4),
      newTotalValue: formatScaledDecimal(newVal, 4),
      unitCostSnapshot: formatScaledDecimal(unitCost, 4),
      valueDelta: formatScaledDecimal(incomingValue, 4),
    };
  }

  // Outgoing movement (-1)
  if (oldQty < deltaQty) {
    throw new Error(
      `Insufficient stock: requested ${formatScaledDecimal(deltaQty, 4)}, available ${formatScaledDecimal(oldQty, 4)}.`,
    );
  }

  const newQty = oldQty - deltaQty;

  // Deterministic zero-balance policy (Master Spec D6): absorb rounding dust when hitting 0.
  if (newQty === 0n) {
    return {
      newQuantity: '0.0000',
      newAverageCost: '0.0000',
      newTotalValue: '0.0000',
      unitCostSnapshot: formatScaledDecimal(oldAvg, 4),
      valueDelta: formatScaledDecimal(-oldVal, 4),
    };
  }

  const rawOutValue = multiplyScaled(deltaQty, 4, oldAvg, 4, 4);
  const outValue = rawOutValue > oldVal ? oldVal : rawOutValue;
  const newVal = oldVal - outValue;

  return {
    newQuantity: formatScaledDecimal(newQty, 4),
    newAverageCost: formatScaledDecimal(oldAvg, 4),
    newTotalValue: formatScaledDecimal(newVal, 4),
    unitCostSnapshot: formatScaledDecimal(oldAvg, 4),
    valueDelta: formatScaledDecimal(-outValue, 4),
  };
}

export interface FefoBatchCandidate {
  batchId: string;
  batchNumber: string;
  expiryDate: string; // YYYY-MM-DD (business-local DATE)
  receivedAt: string; // ISO-8601 timestamp
  quantityOnHand: DecimalInput;
}

export interface FefoAllocationPlanItem {
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  allocatedQuantity: string;
  isExpired: boolean;
}

/**
 * Plans FEFO (First Expired, First Out) allocations mirroring Master Spec E6:
 * - Earliest `expiryDate` first, tie-break by `receivedAt` ASC then `batchId` ASC.
 * - Expired batches (`expiryDate < businessDate`) are excluded for normal reasons.
 * - Disposal with `reasonCode === 'expired'` may allocate expired batches.
 * - Rejects if eligible quantity is insufficient.
 */
export function planFefoAllocations(params: {
  batches: readonly FefoBatchCandidate[];
  requestedBaseQuantity: DecimalInput;
  businessDate: string; // YYYY-MM-DD
  reasonCode: StockOutReasonCode;
}): FefoAllocationPlanItem[] {
  const requested = parseScaledDecimal(params.requestedBaseQuantity, 4);
  if (requested <= 0n) {
    throw new Error('Requested quantity for FEFO allocation must be greater than zero.');
  }

  const allowExpired = params.reasonCode === 'expired';

  const eligible = params.batches
    .map((batch) => ({
      ...batch,
      qtyScaled: parseScaledDecimal(batch.quantityOnHand, 4),
      isExpired: batch.expiryDate < params.businessDate,
    }))
    .filter((batch) => batch.qtyScaled > 0n && (allowExpired || !batch.isExpired))
    .sort((a, b) => {
      if (a.expiryDate !== b.expiryDate) {
        return a.expiryDate < b.expiryDate ? -1 : 1;
      }
      if (a.receivedAt !== b.receivedAt) {
        return a.receivedAt < b.receivedAt ? -1 : 1;
      }
      if (a.batchId !== b.batchId) {
        return a.batchId < b.batchId ? -1 : 1;
      }
      return 0;
    });

  let remaining = requested;
  const allocations: FefoAllocationPlanItem[] = [];

  for (const batch of eligible) {
    if (remaining <= 0n) {
      break;
    }

    const take = batch.qtyScaled >= remaining ? remaining : batch.qtyScaled;
    allocations.push({
      batchId: batch.batchId,
      batchNumber: batch.batchNumber,
      expiryDate: batch.expiryDate,
      allocatedQuantity: formatScaledDecimal(take, 4),
      isExpired: batch.isExpired,
    });
    remaining -= take;
  }

  if (remaining > 0n) {
    const totalEligible = eligible.reduce((acc, b) => acc + b.qtyScaled, 0n);
    throw new Error(
      `Insufficient eligible batch stock for FEFO allocation: requested ${formatScaledDecimal(requested, 4)}, eligible ${formatScaledDecimal(totalEligible, 4)}.`,
    );
  }

  return allocations;
}

export type StockStatus = 'out_of_stock' | 'low_stock' | 'in_stock';

export interface StockAvailabilityResult {
  status: StockStatus;
  quantityOnHand: string;
  minStockLevel: string;
  isSufficientForRequest?: boolean;
  shortfall?: string;
}

/**
 * Evaluates stock status per Master Spec F8:
 * - Out of Stock: quantity = 0
 * - Low Stock: quantity > 0 and quantity <= minStockLevel
 * - In Stock: quantity > minStockLevel
 */
export function evaluateStockAvailability(params: {
  quantityOnHand: DecimalInput;
  minStockLevel: DecimalInput;
  requestedBaseQuantity?: DecimalInput;
}): StockAvailabilityResult {
  const qty = parseScaledDecimal(params.quantityOnHand, 4);
  const min = parseScaledDecimal(params.minStockLevel, 4);

  if (qty < 0n || min < 0n) {
    throw new Error('Stock quantity and minimum stock level cannot be negative.');
  }

  const status: StockStatus = qty === 0n ? 'out_of_stock' : qty <= min ? 'low_stock' : 'in_stock';

  const result: StockAvailabilityResult = {
    status,
    quantityOnHand: formatScaledDecimal(qty, 4),
    minStockLevel: formatScaledDecimal(min, 4),
  };

  if (params.requestedBaseQuantity !== undefined) {
    const requested = parseScaledDecimal(params.requestedBaseQuantity, 4);
    if (requested <= 0n) {
      throw new Error('Requested quantity must be greater than zero.');
    }
    const sufficient = qty >= requested;
    result.isSufficientForRequest = sufficient;
    result.shortfall = sufficient ? '0.0000' : formatScaledDecimal(requested - qty, 4);
  }

  return result;
}

export type ExpiryAlertLevel = 'expired' | 'expiring_soon' | 'ok';
export type ExpiryBucketKey = 'expired' | 'due_1d' | 'due_7d' | 'due_14d' | 'due_30d' | 'safe';
export type ExpiryCategoryFilter = 'all' | ExpiryBucketKey;

export const DEFAULT_EXPIRY_WARNING_THRESHOLDS = [1, 7, 14, 30] as const;

export interface ExpiryStatusResult {
  level: ExpiryAlertLevel;
  daysUntilExpiry: number;
  matchedThresholdDays: number | null;
}

export function normalizeExpiryWarningThresholds(days?: readonly number[]): number[] {
  const unique = Array.from(
    new Set(
      (days ?? DEFAULT_EXPIRY_WARNING_THRESHOLDS).filter(
        (d) => Number.isInteger(d) && d >= 1 && d <= 365,
      ),
    ),
  ).sort((a, b) => a - b);

  return unique.length > 0 ? unique : [...DEFAULT_EXPIRY_WARNING_THRESHOLDS];
}

/**
 * Classifies days-until-expiry into the 5 canonical StockWise M4 Phase 2 alert buckets
 * (`expired`, `due_1d`, `due_7d`, `due_14d`, `due_30d`) plus `safe` (> 30 days).
 */
export function classifyExpiryBucket(daysUntilExpiry: number): ExpiryBucketKey {
  if (daysUntilExpiry < 0) return 'expired';
  if (daysUntilExpiry <= 1) return 'due_1d';
  if (daysUntilExpiry <= 7) return 'due_7d';
  if (daysUntilExpiry <= 14) return 'due_14d';
  if (daysUntilExpiry <= 30) return 'due_30d';
  return 'safe';
}

/**
 * Exclusive category filter sharing the canonical classification of `classifyExpiryBucket()`:
 * - `expired`: daysUntilExpiry < 0
 * - `due_1d`:  0 <= daysUntilExpiry <= 1  (Today–1 day)
 * - `due_7d`:  2 <= daysUntilExpiry <= 7  (2–7 days)
 * - `due_14d`: 8 <= daysUntilExpiry <= 14 (8–14 days)
 * - `due_30d`: 15 <= daysUntilExpiry <= 30 (15–30 days)
 * - `safe`:    daysUntilExpiry > 30
 *
 * Every positive-quantity batch belongs to exactly one exclusive bucket.
 */
export function matchesExpiryCategory(
  daysUntilExpiry: number,
  category: ExpiryCategoryFilter,
): boolean {
  if (category === 'all') {
    return true;
  }
  return classifyExpiryBucket(daysUntilExpiry) === category;
}

/**
 * Deterministic FEFO comparator matching PostgreSQL `rpc_create_and_post_inventory_transaction`:
 * `expiryDate ASC`, tie-break by `receivedAt ASC`, then `batchId ASC`.
 */
export function compareFefoBatches(
  a: { expiryDate: string; receivedAt: string; batchId: string },
  b: { expiryDate: string; receivedAt: string; batchId: string },
): number {
  if (a.expiryDate !== b.expiryDate) {
    return a.expiryDate < b.expiryDate ? -1 : 1;
  }
  if (a.receivedAt !== b.receivedAt) {
    return a.receivedAt < b.receivedAt ? -1 : 1;
  }
  if (a.batchId !== b.batchId) {
    return a.batchId < b.batchId ? -1 : 1;
  }
  return 0;
}

/**
 * Evaluates batch expiry alert level against business-local DATE (Master Spec D7 & F8).
 */
export function evaluateExpiryStatus(params: {
  expiryDate: string; // YYYY-MM-DD
  businessDate: string; // YYYY-MM-DD
  warningThresholdsDays?: readonly number[];
}): ExpiryStatusResult {
  const expiryMs = Date.parse(`${params.expiryDate}T00:00:00Z`);
  const todayMs = Date.parse(`${params.businessDate}T00:00:00Z`);

  if (Number.isNaN(expiryMs) || Number.isNaN(todayMs)) {
    throw new Error('Invalid YYYY-MM-DD date provided for expiry evaluation.');
  }

  const daysUntilExpiry = Math.round((expiryMs - todayMs) / 86_400_000);

  if (daysUntilExpiry < 0) {
    return {
      level: 'expired',
      daysUntilExpiry,
      matchedThresholdDays: null,
    };
  }

  const thresholds = normalizeExpiryWarningThresholds(params.warningThresholdsDays);

  for (const threshold of thresholds) {
    if (daysUntilExpiry <= threshold) {
      return {
        level: 'expiring_soon',
        daysUntilExpiry,
        matchedThresholdDays: threshold,
      };
    }
  }

  return {
    level: 'ok',
    daysUntilExpiry,
    matchedThresholdDays: null,
  };
}

export interface LedgerMovementSnapshot {
  batchId: string | null;
  quantityDelta: DecimalInput;
  valueDelta: DecimalInput;
}

export interface BatchBalanceSnapshot {
  batchId: string;
  quantityOnHand: DecimalInput;
}

export interface ReconciliationCheckInput {
  tracksExpiry: boolean;
  balanceQuantity: DecimalInput;
  balanceAverageCost: DecimalInput;
  balanceTotalValue: DecimalInput;
  movements: readonly LedgerMovementSnapshot[];
  batchBalances?: readonly BatchBalanceSnapshot[];
}

export interface ReconciliationCheckResult {
  isConsistent: boolean;
  expectedQuantity: string;
  expectedTotalValue: string;
  expectedAverageCost: string;
  discrepancies: string[];
}

/**
 * Pure domain reconciliation check matching Master Spec D5:
 * checks aggregate quantity, total value, average cost, and (for expiry-tracked
 * products) batch balance sum and per-batch ledger totals.
 */
export function evaluateReconciliation(input: ReconciliationCheckInput): ReconciliationCheckResult {
  const recordedQty = parseScaledDecimal(input.balanceQuantity, 4);
  const recordedAvg = parseScaledDecimal(input.balanceAverageCost, 4);
  const recordedVal = parseScaledDecimal(input.balanceTotalValue, 4);

  let ledgerQty = 0n;
  let ledgerVal = 0n;
  const ledgerByBatch = new Map<string, bigint>();

  for (const mv of input.movements) {
    const q = parseScaledDecimal(mv.quantityDelta, 4);
    const v = parseScaledDecimal(mv.valueDelta, 4);
    ledgerQty += q;
    ledgerVal += v;

    if (mv.batchId !== null) {
      ledgerByBatch.set(mv.batchId, (ledgerByBatch.get(mv.batchId) ?? 0n) + q);
    }
  }

  const expectedAvg = ledgerQty === 0n ? 0n : divideScaled(ledgerVal, 4, ledgerQty, 4, 4);
  const discrepancies: string[] = [];

  if (recordedQty !== ledgerQty) {
    discrepancies.push(
      `Aggregate quantity mismatch: balance=${formatScaledDecimal(recordedQty, 4)}, ledger=${formatScaledDecimal(ledgerQty, 4)}.`,
    );
  }

  if (recordedVal !== ledgerVal) {
    discrepancies.push(
      `Total value mismatch: balance=${formatScaledDecimal(recordedVal, 4)}, ledger=${formatScaledDecimal(ledgerVal, 4)}.`,
    );
  }

  if (ledgerQty === 0n && recordedAvg !== 0n) {
    discrepancies.push(
      `Zero-balance average cost policy mismatch: expected 0.0000, recorded=${formatScaledDecimal(recordedAvg, 4)}.`,
    );
  } else if (ledgerQty > 0n) {
    const impliedVal = multiplyScaled(recordedQty, 4, recordedAvg, 4, 4);
    const diff = impliedVal > recordedVal ? impliedVal - recordedVal : recordedVal - impliedVal;
    // Allow small cumulative rounding tolerance between avg_cost*qty and total_value
    // while flagging actual drift from ledger-derived average cost.
    const avgDiff =
      recordedAvg > expectedAvg ? recordedAvg - expectedAvg : expectedAvg - recordedAvg;
    if (avgDiff > 1n && diff > recordedQty) {
      discrepancies.push(
        `Average unit cost mismatch: balance=${formatScaledDecimal(recordedAvg, 4)}, expected=${formatScaledDecimal(expectedAvg, 4)}.`,
      );
    }
  }

  if (input.tracksExpiry) {
    const batches = input.batchBalances ?? [];
    let batchSum = 0n;
    const seenBatchIds = new Set<string>();

    for (const batch of batches) {
      const bQty = parseScaledDecimal(batch.quantityOnHand, 4);
      batchSum += bQty;
      seenBatchIds.add(batch.batchId);

      const expectedBatchQty = ledgerByBatch.get(batch.batchId) ?? 0n;
      if (bQty !== expectedBatchQty) {
        discrepancies.push(
          `Batch ${batch.batchId} mismatch: balance=${formatScaledDecimal(bQty, 4)}, ledger=${formatScaledDecimal(expectedBatchQty, 4)}.`,
        );
      }
    }

    for (const [batchId, expectedBatchQty] of ledgerByBatch.entries()) {
      if (!seenBatchIds.has(batchId) && expectedBatchQty !== 0n) {
        discrepancies.push(
          `Missing batch_inventory_balances row for batch ${batchId}: ledger=${formatScaledDecimal(expectedBatchQty, 4)}.`,
        );
      }
    }

    if (batchSum !== recordedQty) {
      discrepancies.push(
        `Aggregate vs batch balance sum mismatch: aggregate=${formatScaledDecimal(recordedQty, 4)}, batch_sum=${formatScaledDecimal(batchSum, 4)}.`,
      );
    }
  }

  return {
    isConsistent: discrepancies.length === 0,
    expectedQuantity: formatScaledDecimal(ledgerQty, 4),
    expectedTotalValue: formatScaledDecimal(ledgerVal, 4),
    expectedAverageCost: formatScaledDecimal(expectedAvg, 4),
    discrepancies,
  };
}
