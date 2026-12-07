import { Keypair, Networks, scValToNative } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ContractCallError, parseContractErrorCode, RpcChain, type Chain } from "../src/chain.js";
import { BlendPool, requestScVal, RequestType, reserveConfigScVal } from "../src/pool.js";

const POOL = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const ASSET = "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ";

/** A pool that only accepts liquidation percentages inside [min, max]. */
function chain(min: number, max: number): Chain {
  return {
    async read(_id, method, args = []) {
      if (method === "get_positions") return { collateral: { 0: 10n }, liabilities: { 0: 5n } };
      if (method === "get_reserve_list") return [ASSET];
      if (method === "get_reserve") {
        return {
          config: { index: 0, decimals: 7, c_factor: 9_000_000, l_factor: 9_000_000 },
          data: { b_rate: 10n ** 12n, d_rate: 10n ** 12n },
        };
      }
      if (method === "new_auction") {
        const percent = Number(scValToNative(args[4]!));
        if (percent < min) throw new ContractCallError(method, "Error(Contract, #1214)");
        if (percent > max) throw new ContractCallError(method, "Error(Contract, #1213)");
        return {};
      }
      throw new ContractCallError(method, "Error(Contract, #1)");
    },
    invoke: async () => ({ hash: "", value: undefined }),
    latestLedger: async () => 1,
  };
}

describe("BlendPool", () => {
  it.each([
    [1, 3],
    [37, 38],
    [97, 100],
  ])("finds an accepted percentage in [%i, %i]", async (min, max) => {
    const plan = await new BlendPool(chain(min, max), POOL).planLiquidation(
      Keypair.random().publicKey(),
    );
    expect(plan.percent).toBeGreaterThanOrEqual(min);
    expect(plan.percent).toBeLessThanOrEqual(max);
    expect(plan.bid).toEqual([ASSET]);
  });

  it("gives up when nothing is accepted", async () => {
    const pool = new BlendPool(chain(101, 101), POOL);
    await expect(pool.planLiquidation(Keypair.random().publicKey())).rejects.toThrow(/no accepted/);
  });

  it("encodes a ReserveConfig struct with sorted keys", () => {
    const value = reserveConfigScVal({ decimals: 7, cFactor: 9_000_000, lFactor: 9_000_000 });
    const keys = Object.keys(scValToNative(value) as Record<string, unknown>);
    expect(keys).toEqual([...keys].sort());
    expect(keys).toHaveLength(13);
  });
});

describe("requestScVal", () => {
  it("encodes a Blend Request struct", () => {
    const value = requestScVal({ type: RequestType.Borrow, assetId: ASSET, amount: 5n });
    expect(scValToNative(value)).toEqual({ address: ASSET, amount: 5n, request_type: 4 });
  });
});

describe("RpcChain", () => {
  it("refuses to sign for the public network", () => {
    expect(
      () =>
        new RpcChain({
          rpcUrl: "https://example.invalid",
          networkPassphrase: Networks.PUBLIC,
          signer: Keypair.random(),
        }),
    ).toThrow(/public network/);
  });

  it("extracts contract error codes", () => {
    expect(parseContractErrorCode("HostError: Error(Contract, #1213)")).toBe(1213);
    expect(parseContractErrorCode("timeout")).toBeNull();
  });
});
