/** Client for the Ballast `liquidator` contract. */
import type { xdr } from "@stellar/stellar-sdk";
import type { Chain, InvokeResult } from "./chain.js";
import { address, i128, u32 } from "./scval.js";

/** `Error::Unprofitable` in the liquidator contract. */
export const LIQUIDATOR_UNPROFITABLE = 4;

export class Liquidator {
  constructor(
    private readonly chain: Chain,
    readonly contractId: string,
    /** Allow-listed keeper account (G...) that signs. */
    readonly keeper: string,
  ) {}

  private args(user: string, percent: number, minProfit: bigint): xdr.ScVal[] {
    return [address(this.keeper), address(user), u32(percent), i128(minProfit)];
  }

  /** Expected profit; throws `ContractCallError` if the call would revert. */
  async simulate(user: string, percent: number, minProfit: bigint): Promise<bigint> {
    const args = this.args(user, percent, minProfit);
    return BigInt((await this.chain.read(this.contractId, "liquidate", args)) as bigint);
  }

  liquidate(user: string, percent: number, minProfit: bigint): Promise<InvokeResult> {
    return this.chain.invoke(this.contractId, "liquidate", this.args(user, percent, minProfit));
  }
}
