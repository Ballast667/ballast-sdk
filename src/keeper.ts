/**
 * Keeper loop: watch borrowers, open liquidation auctions for unhealthy ones and
 * fill them through the liquidator contract (which redeems atomically) as soon
 * as simulation shows at least `minProfit`.
 */
import { ContractCallError } from "./chain.js";
import { auctionModifiers, fillPercentForCapital, type ReserveInfo } from "./health.js";
import { LIQUIDATOR_UNPROFITABLE, type Liquidator } from "./liquidator.js";
import type { BlendPool } from "./pool.js";

export type KeeperAction =
  | { user: string; type: "healthy"; healthFactor: number }
  | { user: string; type: "auction-created"; percent: number; healthFactor: number }
  | { user: string; type: "waiting"; reason: string }
  | { user: string; type: "liquidated"; profit: bigint; hash: string }
  | { user: string; type: "would-act"; detail: string }
  | { user: string; type: "error"; message: string };

export interface KeeperOptions {
  pool: Pick<BlendPool, "health" | "auction" | "planLiquidation" | "createAuction"> & {
    reserves?: () => Promise<ReserveInfo[]>;
  };
  /**
   * Optional callback returning the liquidator's available working capital in
   * underlying units for a debt asset. When provided alongside `pool.reserves`,
   * auction fills are sized to available capital (0..100%).
   */
  workingCapital?: (assetId: string) => Promise<bigint> | bigint;
  liquidator: Pick<Liquidator, "simulate" | "liquidate">;
  latestLedger: () => Promise<number>;
  /** Borrowers to watch. */
  users: () => Promise<string[]> | string[];
  /** Smallest acceptable profit in debt-asset units. */
  minProfit: bigint;
  /** Report what would happen without submitting transactions. */
  dryRun?: boolean;
  onAction?: (action: KeeperAction) => void;
}

export class Keeper {
  constructor(private readonly options: KeeperOptions) {
    if (options.minProfit < 0n) throw new Error("minProfit must not be negative");
  }

  /** One pass over all watched users. A failure for one never stops the others. */
  async tick(): Promise<KeeperAction[]> {
    const actions: KeeperAction[] = [];
    for (const user of await this.options.users()) {
      let action: KeeperAction;
      try {
        action = await this.handle(user);
      } catch (error) {
        action = { user, type: "error", message: (error as Error).message };
      }
      actions.push(action);
      this.options.onAction?.(action);
    }
    return actions;
  }

  private async handle(user: string): Promise<KeeperAction> {
    const { pool, liquidator, minProfit, dryRun } = this.options;
    const auction = await pool.auction(user);

    if (!auction) {
      const { healthFactor } = await pool.health(user);
      if (healthFactor >= 1) return { user, type: "healthy", healthFactor };
      const plan = await pool.planLiquidation(user);
      if (dryRun) {
        return { user, type: "would-act", detail: `create auction for ${plan.percent}%` };
      }
      await pool.createAuction(user, plan);
      return { user, type: "auction-created", percent: plan.percent, healthFactor };
    }

    const ledger = await this.options.latestLedger();
    if (ledger < auction.block) {
      return { user, type: "waiting", reason: "auction has not started" };
    }

    let fillPercent = 100;
    if (this.options.workingCapital && pool.reserves && Object.keys(auction.bid).length > 0) {
      const reserves = await pool.reserves();
      const { bid: bidMod } = auctionModifiers(auction.block, ledger);
      const balances = new Map<string, bigint>();
      for (const assetId of Object.keys(auction.bid)) {
        balances.set(assetId, await this.options.workingCapital(assetId));
      }
      fillPercent = fillPercentForCapital(auction.bid, reserves, balances, bidMod);
      if (fillPercent <= 0) {
        return { user, type: "waiting", reason: "insufficient working capital" };
      }
    }

    try {
      const expected = await liquidator.simulate(user, fillPercent, minProfit);
      if (dryRun) {
        return { user, type: "would-act", detail: `liquidate ${fillPercent}% for ${expected}` };
      }
    } catch (error) {
      if (error instanceof ContractCallError && error.code === LIQUIDATOR_UNPROFITABLE) {
        return { user, type: "waiting", reason: "not yet profitable" };
      }
      throw error;
    }
    const sent = await liquidator.liquidate(user, fillPercent, minProfit);
    return { user, type: "liquidated", profit: BigInt(sent.value as bigint), hash: sent.hash };
  }

  /** Repeat `tick` until `signal` aborts. */
  async run(intervalMs: number, signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted) {
      try {
        await this.tick();
      } catch (error) {
        this.options.onAction?.({ user: "*", type: "error", message: (error as Error).message });
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, intervalMs);
        signal?.addEventListener("abort", done, { once: true });
        if (signal?.aborted) done();
      });
    }
  }
}
