/** Blend v2 health factor and auction math, with the pool's rounding. */

/** Blend rates (b_rate, d_rate) use 12 decimals. */
export const SCALAR_12 = 1_000_000_000_000n;
/** Factors and the health factor use 7 decimals. */
export const SCALAR_7 = 10_000_000n;

export interface ReserveInfo {
  index: number;
  assetId: string;
  decimals: number;
  cFactor: bigint;
  lFactor: bigint;
  bRate: bigint;
  dRate: bigint;
}

export interface Positions {
  /** reserve index -> bTokens */
  collateral: Map<number, bigint>;
  /** reserve index -> dTokens */
  liabilities: Map<number, bigint>;
}

export interface Health {
  /** Collateral value after collateral factors, in oracle units. */
  collateralBase: bigint;
  /** Debt value after liability factors, in oracle units. */
  liabilityBase: bigint;
  /** `Infinity` without debt. Below 1 the position can be liquidated. */
  healthFactor: number;
}

const mulCeil = (a: bigint, b: bigint, d: bigint): bigint => (a * b + d - 1n) / d;

/**
 * @param prices asset id -> price in oracle units. A held reserve without a price
 * throws, as the pool itself would.
 */
export function computeHealth(
  positions: Positions,
  reserves: ReserveInfo[],
  prices: Map<string, bigint>,
): Health {
  const byIndex = new Map(reserves.map((r) => [r.index, r]));
  const lookup = (index: number) => {
    const reserve = byIndex.get(index);
    if (!reserve) throw new Error(`unknown reserve index ${index}`);
    const price = prices.get(reserve.assetId);
    if (price === undefined) throw new Error(`no price for ${reserve.assetId}`);
    return { reserve, price, scale: 10n ** BigInt(reserve.decimals) };
  };

  let collateralBase = 0n;
  for (const [index, bTokens] of positions.collateral) {
    const { reserve, price, scale } = lookup(index);
    const underlying = (bTokens * reserve.bRate) / SCALAR_12;
    const value = (underlying * price) / scale;
    collateralBase += (value * reserve.cFactor) / SCALAR_7;
  }
  let liabilityBase = 0n;
  for (const [index, dTokens] of positions.liabilities) {
    const { reserve, price, scale } = lookup(index);
    const underlying = mulCeil(dTokens, reserve.dRate, SCALAR_12);
    const value = mulCeil(underlying, price, scale);
    liabilityBase += mulCeil(value, SCALAR_7, reserve.lFactor);
  }
  const healthFactor =
    liabilityBase === 0n
      ? Number.POSITIVE_INFINITY
      : Number((collateralBase * SCALAR_7) / liabilityBase) / Number(SCALAR_7);
  return { collateralBase, liabilityBase, healthFactor };
}

/** Fraction of the lot received and of the bid paid, at `ledger`. */
export function auctionModifiers(
  auctionBlock: number,
  ledger: number,
): { lot: number; bid: number } {
  const elapsed = Math.max(0, ledger - auctionBlock);
  if (elapsed <= 200) return { lot: elapsed / 200, bid: 1 };
  return { lot: 1, bid: Math.max(0, 1 - (elapsed - 200) / 200) };
}

/**
 * Computes the maximum integer auction fill percentage (0..100) affordable with the
 * liquidator's available working capital, given the auction's dToken bid amounts,
 * reserve `d_rate` values, and optional Dutch auction bid modifier (<= 1).
 */
export function fillPercentForCapital(
  bidDTokens: Record<string, bigint>,
  reserves: ReserveInfo[],
  availableCapital: Map<string, bigint>,
  bidModifier = 1,
): number {
  const entries = Object.entries(bidDTokens).filter(([, dTokens]) => dTokens > 0n);
  if (entries.length === 0) return 100;

  const byAsset = new Map(reserves.map((r) => [r.assetId, r]));
  const clampedMod = Math.max(0, Math.min(1, bidModifier));
  const modScaled = BigInt(Math.ceil(clampedMod * Number(SCALAR_7)));

  let maxPercent = 100;
  for (const [assetId, dTokens] of entries) {
    const reserve = byAsset.get(assetId);
    if (!reserve) throw new Error(`unknown bid reserve ${assetId}`);
    const fullUnderlying = mulCeil(dTokens, reserve.dRate, SCALAR_12);
    const required = mulCeil(fullUnderlying, modScaled, SCALAR_7);
    if (required <= 0n) continue;
    const avail = availableCapital.get(assetId) ?? 0n;
    if (avail <= 0n) return 0;
    const pct = Number((avail * 100n) / required);
    if (pct < maxPercent) maxPercent = pct;
  }
  return Math.max(0, Math.min(100, Math.floor(maxPercent)));
}
