/**
 * Run the liquidation keeper. Starts in dry-run mode unless DRY_RUN=0.
 * The keeper account must be allow-listed with `liquidator.set_keeper`.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { BlendPool, Keeper, Liquidator, RpcChain } from "../src/index.js";
import { network, required } from "./env.js";

const signer = Keypair.fromSecret(required("KEEPER_SECRET"));
const chain = new RpcChain({ ...network(), signer });
const users = required("BORROWERS")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);

const keeper = new Keeper({
  pool: new BlendPool(chain, required("BLEND_POOL_ID")),
  liquidator: new Liquidator(chain, required("LIQUIDATOR_ID"), signer.publicKey()),
  latestLedger: () => chain.latestLedger(),
  users: () => users,
  minProfit: BigInt(process.env.MIN_PROFIT ?? "1"),
  dryRun: process.env.DRY_RUN !== "0",
  onAction: (action) =>
    console.log(JSON.stringify(action, (_, v) => (typeof v === "bigint" ? v.toString() : v))),
});

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
await keeper.run(Number(process.env.INTERVAL_MS ?? "10000"), stop.signal);
