/**
 * In-memory counters and timestamps for a {@link Keeper} loop.
 *
 * Pass `stats.onAction` as the keeper's `onAction` callback to track counts
 * per {@link KeeperAction} type, cumulative liquidation profit, and the time
 * of the last successful and failed actions.
 */
import type { KeeperAction } from "./keeper.js";

export type KeeperActionType = KeeperAction["type"];

export interface KeeperStatsSnapshot {
  counts: Record<KeeperActionType, number>;
  total: number;
  totalProfit: bigint;
  lastActionAt: Date | null;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
}

function emptyCounts(): Record<KeeperActionType, number> {
  return {
    healthy: 0,
    "auction-created": 0,
    waiting: 0,
    liquidated: 0,
    "would-act": 0,
    error: 0,
  };
}

export class KeeperStats {
  private counts: Record<KeeperActionType, number> = emptyCounts();
  private total = 0;
  private totalProfit = 0n;
  private lastActionAt: Date | null = null;
  private lastSuccessAt: Date | null = null;
  private lastErrorAt: Date | null = null;
  private lastError: string | null = null;

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Callback suitable for {@link KeeperOptions.onAction}. */
  readonly onAction = (action: KeeperAction): void => {
    this.record(action);
  };

  record(action: KeeperAction): void {
    const at = this.now();
    this.counts[action.type] += 1;
    this.total += 1;
    this.lastActionAt = at;

    if (action.type === "error") {
      this.lastErrorAt = at;
      this.lastError = action.message;
      return;
    }

    this.lastSuccessAt = at;
    if (action.type === "liquidated") {
      this.totalProfit += action.profit;
    }
  }

  snapshot(): KeeperStatsSnapshot {
    return {
      counts: { ...this.counts },
      total: this.total,
      totalProfit: this.totalProfit,
      lastActionAt: this.lastActionAt,
      lastSuccessAt: this.lastSuccessAt,
      lastErrorAt: this.lastErrorAt,
      lastError: this.lastError,
    };
  }

  reset(): void {
    this.counts = emptyCounts();
    this.total = 0;
    this.totalProfit = 0n;
    this.lastActionAt = null;
    this.lastSuccessAt = null;
    this.lastErrorAt = null;
    this.lastError = null;
  }
}

export function createKeeperStats(now?: () => Date): KeeperStats {
  return new KeeperStats(now);
}
