/**
 * Run the liquidation keeper. Starts in dry-run mode unless DRY_RUN=0.
 * The keeper account must be allow-listed with `liquidator.set_keeper`.
 * Set DISCOVER_BORROWERS=1 to discover borrowers from Blend pool `borrow` events
 * (optionally combined with a static BORROWERS seed list).
 */
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { BlendPool, BorrowerDiscovery, Keeper, Liquidator, RpcChain } from "../src/index.js";
import { network, required } from "./env.js";

const signer = Keypair.fromSecret(required("KEEPER_SECRET"));
const net = network();
const chain = new RpcChain({ ...net, signer });
const poolId = required("BLEND_POOL_ID");

const seedUsers = (process.env.BORROWERS ?? "")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);

let usersCallback: () => Promise<string[]> | string[];
if (process.env.DISCOVER_BORROWERS === "1") {
  const server = new rpc.Server(net.rpcUrl);
  const discovery = new BorrowerDiscovery({
    poolId,
    eventSource: server as unknown as ConstructorParameters<
      typeof BorrowerDiscovery
    >[0]["eventSource"],
    seedBorrowers: seedUsers,
    startLedger: process.env.START_LEDGER ? Number(process.env.START_LEDGER) : undefined,
    cursor: process.env.DISCOVERY_CURSOR,
  });
  usersCallback = discovery.asUsersCallback();
} else {
  if (seedUsers.length === 0) {
    throw new Error("missing environment variable BORROWERS (or set DISCOVER_BORROWERS=1)");
  }
  usersCallback = () => seedUsers;
}

const keeper = new Keeper({
  pool: new BlendPool(chain, poolId),
  liquidator: new Liquidator(chain, required("LIQUIDATOR_ID"), signer.publicKey()),
  latestLedger: () => chain.latestLedger(),
  users: usersCallback,
  minProfit: BigInt(process.env.MIN_PROFIT ?? "1"),
  dryRun: process.env.DRY_RUN !== "0",
  onAction: (action) =>
    console.log(JSON.stringify(action, (_, v) => (typeof v === "bigint" ? v.toString() : v))),
});

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
await keeper.run(Number(process.env.INTERVAL_MS ?? "10000"), stop.signal);
