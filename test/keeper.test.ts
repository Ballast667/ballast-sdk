import { describe, expect, it, vi } from "vitest";
import { ContractCallError } from "../src/chain.js";
import { Keeper, type KeeperOptions } from "../src/keeper.js";

const unprofitable = () => new ContractCallError("liquidate", "HostError: Error(Contract, #4)");

function setup(overrides: { healthFactor?: number; auctionBlock?: number | null } = {}) {
  const { healthFactor = 1.2, auctionBlock = null } = overrides;
  const pool = {
    health: vi.fn().mockResolvedValue({ healthFactor }),
    auction: vi
      .fn()
      .mockResolvedValue(auctionBlock === null ? null : { bid: {}, lot: {}, block: auctionBlock }),
    planLiquidation: vi.fn().mockResolvedValue({ percent: 40, bid: ["U"], lot: ["F"] }),
    createAuction: vi.fn().mockResolvedValue({ hash: "a", value: undefined }),
  };
  const liquidator = {
    simulate: vi.fn().mockResolvedValue(64n),
    liquidate: vi.fn().mockResolvedValue({ hash: "h", value: 64n }),
  };
  const options: KeeperOptions = {
    pool,
    liquidator,
    users: () => ["alice"],
    latestLedger: async () => 500,
    minProfit: 1n,
  };
  return { pool, liquidator, options };
}

describe("Keeper.tick", () => {
  it("leaves healthy positions alone", async () => {
    const { pool, options } = setup();
    const [action] = await new Keeper(options).tick();
    expect(action?.type).toBe("healthy");
    expect(pool.createAuction).not.toHaveBeenCalled();
  });

  it("opens an auction for an unhealthy position", async () => {
    const { pool, options } = setup({ healthFactor: 0.97 });
    const [action] = await new Keeper(options).tick();
    expect(action).toMatchObject({ type: "auction-created", percent: 40 });
    expect(pool.createAuction).toHaveBeenCalledOnce();
  });

  it("waits for the auction to start", async () => {
    const { liquidator, options } = setup({ auctionBlock: 501 });
    const [action] = await new Keeper(options).tick();
    expect(action?.type).toBe("waiting");
    expect(liquidator.simulate).not.toHaveBeenCalled();
  });

  it("waits while the fill is unprofitable", async () => {
    const { liquidator, options } = setup({ auctionBlock: 400 });
    liquidator.simulate.mockRejectedValue(unprofitable());
    const [action] = await new Keeper(options).tick();
    expect(action).toMatchObject({ type: "waiting", reason: "not yet profitable" });
    expect(liquidator.liquidate).not.toHaveBeenCalled();
  });

  it("liquidates once simulation succeeds", async () => {
    const { liquidator, options } = setup({ auctionBlock: 300 });
    const [action] = await new Keeper(options).tick();
    expect(action).toMatchObject({ type: "liquidated", profit: 64n, hash: "h" });
    expect(liquidator.liquidate).toHaveBeenCalledWith("alice", 100, 1n);
  });

  it("submits nothing in dry-run mode", async () => {
    for (const state of [{ healthFactor: 0.9 }, { auctionBlock: 300 }]) {
      const { pool, liquidator, options } = setup(state);
      const [action] = await new Keeper({ ...options, dryRun: true }).tick();
      expect(action?.type).toBe("would-act");
      expect(pool.createAuction).not.toHaveBeenCalled();
      expect(liquidator.liquidate).not.toHaveBeenCalled();
    }
  });

  it("isolates a failing user from the others", async () => {
    const { pool, options } = setup();
    pool.auction.mockRejectedValueOnce(new Error("rpc timeout"));
    const actions = await new Keeper({ ...options, users: () => ["bad", "good"] }).tick();
    expect(actions.map((a) => a.type)).toEqual(["error", "healthy"]);
  });

  it("rejects a negative minProfit", () => {
    const { options } = setup();
    expect(() => new Keeper({ ...options, minProfit: -1n })).toThrow();
  });

  it("stops running when aborted", async () => {
    const { options } = setup();
    const controller = new AbortController();
    const onAction = vi.fn(() => controller.abort());
    await new Keeper({ ...options, onAction }).run(60_000, controller.signal);
    expect(onAction).toHaveBeenCalledOnce();
  });
});
