/** Read and set-up helpers for a Blend v2 pool. */
import type { xdr } from "@stellar/stellar-sdk";
import type { Chain, InvokeResult } from "./chain.js";
import { ContractCallError } from "./chain.js";
import { computeHealth, type Health, type Positions, type ReserveInfo } from "./health.js";
import { address, bool, i128, stellarAsset, struct, u32, vec } from "./scval.js";

/** Blend v2 pool error codes used for control flow. */
export const BLEND_LIQ_TOO_LARGE = 1213;
export const BLEND_LIQ_TOO_SMALL = 1214;

const USER_LIQUIDATION = 0;

export interface Auction {
  bid: Record<string, bigint>;
  lot: Record<string, bigint>;
  block: number;
}

export interface LiquidationPlan {
  percent: number;
  bid: string[];
  lot: string[];
}

function toMap(value: unknown): Map<number, bigint> {
  const entries = Object.entries((value ?? {}) as Record<string, bigint>);
  return new Map(entries.map(([k, v]) => [Number(k), BigInt(v)]));
}

export class BlendPool {
  constructor(
    private readonly chain: Chain,
    readonly contractId: string,
  ) {}

  async positions(user: string): Promise<Positions> {
    const raw = (await this.chain.read(this.contractId, "get_positions", [address(user)])) as {
      collateral: unknown;
      liabilities: unknown;
    };
    return { collateral: toMap(raw.collateral), liabilities: toMap(raw.liabilities) };
  }

  async reserves(): Promise<ReserveInfo[]> {
    const ids = (await this.chain.read(this.contractId, "get_reserve_list")) as string[];
    return Promise.all(
      ids.map(async (assetId) => {
        const r = (await this.chain.read(this.contractId, "get_reserve", [address(assetId)])) as {
          config: Record<string, number>;
          data: Record<string, bigint>;
        };
        return {
          assetId,
          index: Number(r.config.index),
          decimals: Number(r.config.decimals),
          cFactor: BigInt(r.config.c_factor!),
          lFactor: BigInt(r.config.l_factor!),
          bRate: BigInt(r.data.b_rate!),
          dRate: BigInt(r.data.d_rate!),
        };
      }),
    );
  }

  async oracleId(): Promise<string> {
    const config = (await this.chain.read(this.contractId, "get_config")) as { oracle: string };
    return config.oracle;
  }

  /** Health of `user` priced by the pool's own oracle. */
  async health(user: string): Promise<Health> {
    const [positions, reserves, oracle] = await Promise.all([
      this.positions(user),
      this.reserves(),
      this.oracleId(),
    ]);
    const held = new Set([...positions.collateral.keys(), ...positions.liabilities.keys()]);
    const prices = new Map<string, bigint>();
    for (const reserve of reserves.filter((r) => held.has(r.index))) {
      const price = (await this.chain.read(oracle, "lastprice", [
        stellarAsset(reserve.assetId),
      ])) as { price: bigint } | null | undefined;
      if (price) prices.set(reserve.assetId, BigInt(price.price));
    }
    return computeHealth(positions, reserves, prices);
  }

  /** The open user-liquidation auction, or `null`. */
  async auction(user: string): Promise<Auction | null> {
    try {
      const raw = (await this.chain.read(this.contractId, "get_auction", [
        u32(USER_LIQUIDATION),
        address(user),
      ])) as Auction;
      return { bid: raw.bid, lot: raw.lot, block: Number(raw.block) };
    } catch (error) {
      // get_auction traps when there is no auction. Network errors must surface.
      if (error instanceof ContractCallError) return null;
      throw error;
    }
  }

  private auctionArgs(user: string, plan: LiquidationPlan): xdr.ScVal[] {
    return [
      u32(USER_LIQUIDATION),
      address(user),
      vec(plan.bid.map(address)),
      vec(plan.lot.map(address)),
      u32(plan.percent),
    ];
  }

  /**
   * Binary-search a liquidation percentage the pool accepts. Blend rejects values
   * that would leave the borrower outside its target health band.
   */
  async planLiquidation(user: string): Promise<LiquidationPlan> {
    const [positions, reserves] = await Promise.all([this.positions(user), this.reserves()]);
    const assetsOf = (held: Map<number, bigint>) =>
      reserves.filter((r) => held.has(r.index)).map((r) => r.assetId);
    const base = { bid: assetsOf(positions.liabilities), lot: assetsOf(positions.collateral) };

    let low = 1;
    let high = 100;
    while (low <= high) {
      const percent = Math.floor((low + high) / 2);
      try {
        await this.chain.read(
          this.contractId,
          "new_auction",
          this.auctionArgs(user, { ...base, percent }),
        );
        return { ...base, percent };
      } catch (error) {
        if (!(error instanceof ContractCallError)) throw error;
        if (error.code === BLEND_LIQ_TOO_LARGE) high = percent - 1;
        else if (error.code === BLEND_LIQ_TOO_SMALL) low = percent + 1;
        else throw error;
      }
    }
    throw new Error(`no accepted liquidation percentage for ${user}`);
  }

  createAuction(user: string, plan: LiquidationPlan): Promise<InvokeResult> {
    return this.chain.invoke(this.contractId, "new_auction", this.auctionArgs(user, plan));
  }

  /** Supply, borrow, repay or withdraw for `user`, who must be the chain signer. */
  submit(user: string, requests: PoolRequest[]): Promise<InvokeResult> {
    return this.chain.invoke(this.contractId, "submit", [
      address(user),
      address(user),
      address(user),
      vec(requests.map(requestScVal)),
    ]);
  }
}

/** Blend v2 `RequestType` values for ordinary position changes. */
export const RequestType = {
  Supply: 0,
  Withdraw: 1,
  SupplyCollateral: 2,
  WithdrawCollateral: 3,
  Borrow: 4,
  Repay: 5,
} as const;

export interface PoolRequest {
  type: (typeof RequestType)[keyof typeof RequestType];
  assetId: string;
  /** Underlying units. */
  amount: bigint;
}

export function requestScVal(r: PoolRequest): xdr.ScVal {
  return struct({ request_type: u32(r.type), address: address(r.assetId), amount: i128(r.amount) });
}

export interface ReserveParams {
  decimals: number;
  /** 7-decimal factors, e.g. 9_000_000 = 0.90. */
  cFactor: number;
  lFactor: number;
  util?: number;
  maxUtil?: number;
  supplyCap?: bigint;
}

/** Argument for the pool's `queue_set_reserve` (Blend `ReserveConfig`). */
export function reserveConfigScVal(p: ReserveParams): xdr.ScVal {
  return struct({
    index: u32(0),
    decimals: u32(p.decimals),
    c_factor: u32(p.cFactor),
    l_factor: u32(p.lFactor),
    util: u32(p.util ?? 7_500_000),
    max_util: u32(p.maxUtil ?? 9_500_000),
    r_base: u32(100_000),
    r_one: u32(500_000),
    r_two: u32(5_000_000),
    r_three: u32(15_000_000),
    reactivity: u32(20),
    supply_cap: i128(p.supplyCap ?? 100_000_000n * 10n ** BigInt(p.decimals)),
    enabled: bool(true),
  });
}
