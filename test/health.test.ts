import { describe, expect, it } from "vitest";
import {
  auctionModifiers,
  computeHealth,
  SCALAR_12,
  type Positions,
  type ReserveInfo,
} from "../src/health.js";

const ONE = 10_000_000n;
const reserve = (
  index: number,
  assetId: string,
  cFactor: bigint,
  lFactor: bigint,
): ReserveInfo => ({
  index,
  assetId,
  decimals: 7,
  cFactor,
  lFactor,
  bRate: SCALAR_12,
  dRate: SCALAR_12,
});
// Same parameters as the Blend scenario in ballast-contracts tests/e2e.
const reserves = [
  reserve(0, "FUND", 9_000_000n, 9_000_000n),
  reserve(1, "USDC", 9_000_000n, 9_500_000n),
];
const position: Positions = {
  collateral: new Map([[0, 1_000n * ONE]]),
  liabilities: new Map([[1, 800n * ONE]]),
};
const prices = (fund: bigint) =>
  new Map([
    ["FUND", fund],
    ["USDC", ONE],
  ]);

describe("computeHealth", () => {
  it("is healthy at par and liquidatable after an 8% NAV drop", () => {
    expect(computeHealth(position, reserves, prices(ONE)).healthFactor).toBeCloseTo(1.06875, 5);
    expect(computeHealth(position, reserves, prices((ONE * 92n) / 100n)).healthFactor).toBeLessThan(
      1,
    );
  });

  it("applies share rates", () => {
    const grown = reserves.map((r) => ({ ...r, dRate: (SCALAR_12 * 11n) / 10n }));
    expect(computeHealth(position, grown, prices(ONE)).healthFactor).toBeCloseTo(1.06875 / 1.1, 5);
  });

  it("is infinite without debt", () => {
    const noDebt = { ...position, liabilities: new Map() };
    expect(computeHealth(noDebt, reserves, prices(ONE)).healthFactor).toBe(Infinity);
  });

  it("refuses to guess a missing price", () => {
    expect(() => computeHealth(position, reserves, new Map([["USDC", ONE]]))).toThrow(/no price/);
  });
});

describe("auctionModifiers", () => {
  it.each([
    [100, 0, 1],
    [200, 0.5, 1],
    [300, 1, 1],
    [400, 1, 0.5],
    [500, 1, 0],
    [900, 1, 0],
  ])("at ledger %i", (ledger, lot, bid) => {
    expect(auctionModifiers(100, ledger)).toEqual({ lot, bid });
  });
});
