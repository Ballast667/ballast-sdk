import { describe, expect, it, vi } from "vitest";
import { Keeper, type KeeperAction, type KeeperOptions } from "../src/keeper.js";
import { createKeeperStats, KeeperStats } from "../src/stats.js";

function clock(timestamps: number[]): () => Date {
  let index = 0;
  return () => {
    const ms = timestamps[Math.min(index, timestamps.length - 1)]!;
    index += 1;
    return new Date(ms);
  };
}

describe("KeeperStats", () => {
  it("starts with zeroed counters and null timestamps", () => {
    const stats = createKeeperStats();
    expect(stats.snapshot()).toEqual({
      counts: {
        healthy: 0,
        "auction-created": 0,
        waiting: 0,
        liquidated: 0,
        "would-act": 0,
        error: 0,
      },
      total: 0,
      totalProfit: 0n,
      lastActionAt: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
    });
  });

  it("counts every action type, sums profit, and tracks success/error times", () => {
    const stats = new KeeperStats(clock([1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000]));
    const actions: KeeperAction[] = [
      { user: "a", type: "healthy", healthFactor: 1.5 },
      { user: "b", type: "auction-created", percent: 50, healthFactor: 0.9 },
      { user: "c", type: "waiting", reason: "not yet profitable" },
      { user: "d", type: "liquidated", profit: 100n, hash: "h1" },
      { user: "e", type: "would-act", detail: "liquidate for 50" },
      { user: "f", type: "error", message: "rpc timeout" },
      { user: "g", type: "liquidated", profit: 250n, hash: "h2" },
    ];

    for (const action of actions) stats.onAction(action);

    expect(stats.snapshot()).toEqual({
      counts: {
        healthy: 1,
        "auction-created": 1,
        waiting: 1,
        liquidated: 2,
        "would-act": 1,
        error: 1,
      },
      total: 7,
      totalProfit: 350n,
      lastActionAt: new Date(7_000),
      lastSuccessAt: new Date(7_000),
      lastErrorAt: new Date(6_000),
      lastError: "rpc timeout",
    });
  });

  it("does not advance lastSuccessAt on errors", () => {
    const stats = createKeeperStats(clock([1_000, 2_000]));
    stats.onAction({ user: "a", type: "healthy", healthFactor: 1.2 });
    stats.onAction({ user: "b", type: "error", message: "boom" });

    const snap = stats.snapshot();
    expect(snap.lastSuccessAt).toEqual(new Date(1_000));
    expect(snap.lastErrorAt).toEqual(new Date(2_000));
    expect(snap.lastActionAt).toEqual(new Date(2_000));
    expect(snap.lastError).toBe("boom");
  });

  it("returns a defensive copy of counts and supports reset()", () => {
    const stats = createKeeperStats(clock([1_000]));
    stats.onAction({ user: "a", type: "healthy", healthFactor: 1.3 });

    const snap = stats.snapshot();
    snap.counts.healthy = 999;
    expect(stats.snapshot().counts.healthy).toBe(1);

    stats.reset();
    expect(stats.snapshot().total).toBe(0);
    expect(stats.snapshot().counts.healthy).toBe(0);
    expect(stats.snapshot().lastSuccessAt).toBeNull();
  });

  it("works directly as Keeper's onAction callback", async () => {
    const stats = createKeeperStats(clock([10_000, 11_000]));
    const options: KeeperOptions = {
      pool: {
        health: vi.fn().mockResolvedValue({ healthFactor: 1.4 }),
        auction: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error("network down")),
        planLiquidation: vi.fn(),
        createAuction: vi.fn(),
      },
      liquidator: {
        simulate: vi.fn(),
        liquidate: vi.fn(),
      },
      users: () => ["alice", "bob"],
      latestLedger: async () => 100,
      minProfit: 1n,
      onAction: stats.onAction,
    };

    await new Keeper(options).tick();

    const snap = stats.snapshot();
    expect(snap.counts.healthy).toBe(1);
    expect(snap.counts.error).toBe(1);
    expect(snap.total).toBe(2);
    expect(snap.lastSuccessAt).toEqual(new Date(10_000));
    expect(snap.lastErrorAt).toEqual(new Date(11_000));
    expect(snap.lastError).toBe("network down");
  });
});
