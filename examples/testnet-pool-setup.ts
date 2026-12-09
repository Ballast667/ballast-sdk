/**
 * The whole Ballast flow on Stellar testnet, from nothing:
 *
 *  1. create throwaway accounts (Friendbot) and a permissioned fund asset,
 *  2. deploy a private Blend v2 instance, the Ballast contracts and a pool,
 *  3. open a borrow position, drop the NAV,
 *  4. let the keeper open the auction and liquidate it through redemption.
 *
 * Keys exist only in memory. Prints the plan and exits unless DRY_RUN=0.
 * A full run takes about 25 minutes, most of it waiting for the Dutch auction.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
  Address,
  Asset,
  AuthRequiredFlag,
  AuthRevocableFlag,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  BlendPool,
  Keeper,
  Liquidator,
  NavOracle,
  Relayer,
  RequestType,
  reserveConfigScVal,
  RpcChain,
  scval,
  TX_VALID_LEDGERS,
  signNav,
  type KeeperAction,
} from "../src/index.js";

const { address, bytes, i128, otherAsset, stellarAsset, str, struct, u32, u64, bool, vec } = scval;

const ONE = 10_000_000n;
const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const friendbot = process.env.FRIENDBOT_URL ?? "https://friendbot.stellar.org";
const networkPassphrase = Networks.TESTNET;
const wasmDir = process.env.WASM_DIR ?? "../ballast-contracts/target/wasm32v1-none/release";
const blendDir = process.env.BLEND_WASM_DIR ?? "../ballast-contracts/tests/e2e/blend-wasm";
const record = process.env.DEPLOYMENT_FILE ?? "testnet-deployment.json";

if (process.env.DRY_RUN !== "0") {
  console.log(`Plan (set DRY_RUN=0 to run on testnet via ${rpcUrl}):
  accounts : fund issuer, token issuer, operator/keeper, borrower (Friendbot)
  assets   : FUND (AUTH_REQUIRED), USDC, BLND, each with its Stellar Asset Contract
  Blend v2 : comet, emitter, backstop, pool factory, pool   (WASM from ${blendDir})
  Ballast  : nav_oracle, liquidator, mock_redeemer          (WASM from ${wasmDir})
  scenario : borrow 800 USDC against 1000 FUND, NAV -8%, auction, liquidate, redeem`);
  process.exit(0);
}

const server = new rpc.Server(rpcUrl);
const log: { step: string; hash: string }[] = [];

const fundIssuer = Keypair.random();
const tokenIssuer = Keypair.random();
const operator = Keypair.random();
const borrower = Keypair.random();
/** The issuer's NAV signing key, separate from its Stellar account. */
const navKey = Keypair.random();

const chainFor = (signer: Keypair) => new RpcChain({ rpcUrl, networkPassphrase, signer });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(
  signer: Keypair,
  step: string,
  operations: xdr.Operation[],
  contractOperation = false,
): Promise<unknown> {
  const [account, latest] = await Promise.all([
    server.getAccount(signer.publicKey()),
    server.getLatestLedger(),
  ]);
  const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase });
  for (const operation of operations) builder.addOperation(operation);
  // Bounded by ledger number, so a local clock behind the network does not matter.
  let tx = builder
    .setTimeout(TimeoutInfinite)
    .setLedgerbounds(0, latest.sequence + TX_VALID_LEDGERS)
    .build();
  // Contract operations need a simulation to get their footprint and resource fee.
  if (contractOperation) tx = await server.prepareTransaction(tx);
  tx.sign(signer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`${step}: rejected on submission ${JSON.stringify(sent.errorResult)}`);
  }
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`${step}: transaction ${sent.hash} ended as ${done.status}`);
  }
  log.push({ step, hash: sent.hash });
  console.log(`ok  ${step}`);
  return done.returnValue ? scValToNative(done.returnValue) : undefined;
}

async function invoke(
  signer: Keypair,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
  step = method,
): Promise<unknown> {
  const sent = await chainFor(signer).invoke(contractId, method, args);
  log.push({ step, hash: sent.hash });
  console.log(`ok  ${step}`);
  return sent.value;
}

/** Contract id that `createCustomContract` will produce for this deployer and salt. */
function contractId(deployer: string, salt: Buffer): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: createHash("sha256").update(networkPassphrase).digest(),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployer).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(createHash("sha256").update(preimage.toXDR()).digest());
}

async function upload(path: string): Promise<Buffer> {
  const wasm = await readFile(path);
  const operation = Operation.uploadContractWasm({ wasm });
  await send(operator, `upload ${path.split("/").pop()}`, [operation], true);
  return createHash("sha256").update(wasm).digest();
}

async function deploy(
  step: string,
  path: string,
  constructorArgs: xdr.ScVal[] = [],
  salt: Buffer = randomBytes(32),
): Promise<string> {
  const wasmHash = await upload(path);
  const operation = Operation.createCustomContract({
    address: new Address(operator.publicKey()),
    wasmHash,
    salt,
    constructorArgs,
  });
  return (await send(operator, `deploy ${step}`, [operation], true)) as string;
}

// ---------------------------------------------------------------- accounts and assets

for (const account of [fundIssuer, tokenIssuer, operator, borrower]) {
  const response = await fetch(`${friendbot}?addr=${account.publicKey()}`);
  if (!response.ok) throw new Error(`friendbot failed with ${response.status}`);
}
console.log("ok  accounts funded");

const fundAsset = new Asset("FUND", fundIssuer.publicKey());
const usdcAsset = new Asset("USDC", tokenIssuer.publicKey());
const blndAsset = new Asset("BLND", tokenIssuer.publicKey());

// The fund token is permissioned: every holder needs the issuer's authorization.
await send(fundIssuer, "set AUTH_REQUIRED and AUTH_REVOCABLE", [
  Operation.setOptions({
    setFlags: AuthRequiredFlag | AuthRevocableFlag,
  }),
]);
await send(operator, "operator trustlines", [
  Operation.changeTrust({ asset: usdcAsset }),
  Operation.changeTrust({ asset: blndAsset }),
]);
await send(borrower, "borrower trustlines", [
  Operation.changeTrust({ asset: usdcAsset }),
  Operation.changeTrust({ asset: fundAsset }),
]);
await send(fundIssuer, "authorize borrower and issue FUND", [
  Operation.setTrustLineFlags({
    trustor: borrower.publicKey(),
    asset: fundAsset,
    flags: { authorized: true },
  }),
  Operation.payment({ destination: borrower.publicKey(), asset: fundAsset, amount: "1000" }),
]);
await send(tokenIssuer, "issue USDC and BLND", [
  Operation.payment({ destination: operator.publicKey(), asset: usdcAsset, amount: "100000" }),
  Operation.payment({ destination: operator.publicKey(), asset: blndAsset, amount: "2001000" }),
]);

const fund = fundAsset.contractId(networkPassphrase);
const usdc = usdcAsset.contractId(networkPassphrase);
const blnd = blndAsset.contractId(networkPassphrase);
for (const asset of [fundAsset, usdcAsset, blndAsset]) {
  const operation = Operation.createStellarAssetContract({ asset });
  await send(operator, `deploy ${asset.getCode()} asset contract`, [operation], true);
}

// ---------------------------------------------------------------- Blend v2

const op = operator.publicKey();
const comet = await deploy("comet", `${blendDir}/comet.wasm`);
await invoke(operator, comet, "init", [
  address(op),
  vec([address(blnd), address(usdc)]),
  vec([i128(8_000_000), i128(2_000_000)]),
  vec([i128(1_000n * ONE), i128(25n * ONE)]),
  i128(30_000),
]);
await invoke(operator, comet, "join_pool", [
  i128(199_900n * ONE),
  vec([i128(2_000_000n * ONE), i128(50_000n * ONE)]),
  address(op),
]);

const backstopSalt = randomBytes(32);
const factorySalt = randomBytes(32);
const backstop = contractId(op, backstopSalt);
const factory = contractId(op, factorySalt);

const emitter = await deploy("emitter", `${blendDir}/emitter.wasm`);
await invoke(tokenIssuer, blnd, "set_admin", [address(emitter)], "make emitter the BLND admin");
await invoke(operator, emitter, "initialize", [address(blnd), address(backstop), address(comet)]);
await deploy(
  "backstop",
  `${blendDir}/backstop.wasm`,
  [address(comet), address(emitter), address(blnd), address(usdc), address(factory), vec([])],
  backstopSalt,
);
const poolHash = await upload(`${blendDir}/pool.wasm`);
await deploy(
  "pool factory",
  `${blendDir}/pool_factory.wasm`,
  [struct({ backstop: address(backstop), blnd_id: address(blnd), pool_hash: bytes(poolHash) })],
  factorySalt,
);

// ---------------------------------------------------------------- Ballast and the pool

const oracle = await deploy("nav_oracle", `${wasmDir}/nav_oracle.wasm`, [
  struct({
    admin: address(op),
    issuer_key: bytes(navKey.rawPublicKey()),
    base: otherAsset("USD"),
    decimals: u32(7),
    resolution: u32(86_400),
    max_age: u64(72_000),
    // Blend rejects prices older than 24 hours, so a longer limit has no effect.
    hard_max_age: u64(86_400),
    max_change_bps: u32(200),
    haircut_bps: u32(100),
  }),
]);
await invoke(operator, oracle, "add_asset", [stellarAsset(fund)]);
await invoke(operator, oracle, "add_pegged_asset", [stellarAsset(usdc)]);

const pool = (await invoke(
  operator,
  factory,
  "deploy",
  [
    address(op),
    str("ballast-demo"),
    bytes(randomBytes(32)),
    address(oracle),
    u32(1_000_000),
    u32(4),
    i128(ONE),
  ],
  "create pool",
)) as string;
for (const [asset, cFactor, lFactor] of [
  [fund, 9_000_000, 9_000_000],
  [usdc, 9_000_000, 9_500_000],
] as const) {
  await invoke(operator, pool, "queue_set_reserve", [
    address(asset),
    reserveConfigScVal({ decimals: 7, cFactor, lFactor }),
  ]);
  await invoke(operator, pool, "set_reserve", [address(asset)]);
}
await invoke(operator, backstop, "deposit", [address(op), address(pool), i128(50_000n * ONE)]);
await invoke(operator, pool, "set_status", [u32(3)]);
await invoke(operator, pool, "update_status");

const redeemer = await deploy("mock_redeemer", `${wasmDir}/mock_redeemer.wasm`, [
  address(op),
  address(fund),
  address(usdc),
  i128(ONE),
  u32(0),
]);
const liquidator = await deploy("liquidator", `${wasmDir}/liquidator.wasm`, [
  address(op),
  address(pool),
  address(usdc),
]);
await invoke(operator, liquidator, "set_keeper", [address(op), bool(true)]);
await invoke(operator, liquidator, "set_redeemer", [address(fund), address(redeemer)]);
for (const holder of [pool, liquidator, redeemer]) {
  await invoke(
    fundIssuer,
    fund,
    "set_authorized",
    [address(holder), bool(true)],
    `issuer authorizes ${holder === pool ? "pool" : holder === redeemer ? "redeemer" : "liquidator"}`,
  );
}
for (const [holder, amount] of [
  [redeemer, 5_000n],
  [liquidator, 2_000n],
] as const) {
  await invoke(operator, usdc, "transfer", [address(op), address(holder), i128(amount * ONE)]);
}

// ---------------------------------------------------------------- position and shock

const operatorChain = chainFor(operator);
const navOracle = new NavOracle(operatorChain, oracle);
const relayer = new Relayer({
  oracle: navOracle,
  issuer: navKey.publicKey(),
  now: () => operatorChain.networkTime(),
});

/** The issuer signs a NAV with the current ledger time and the relayer pushes it. */
async function publish(nav: bigint) {
  const timestamp = await operatorChain.networkTime();
  const signature = signNav(navKey, { oracleId: oracle, assetId: fund, nav, timestamp });
  const [result] = await relayer.relay([{ assetId: fund, nav, timestamp, signature }]);
  console.log(`ok  relay NAV ${nav}: ${result!.status}`);
  if (result!.status === "pushed") log.push({ step: `push_nav ${nav}`, hash: result!.detail! });
  return result!.status;
}

if ((await publish(ONE)) !== "pushed") throw new Error("first NAV was not accepted");
const operatorPool = new BlendPool(operatorChain, pool);
await operatorPool.submit(op, [{ type: RequestType.Supply, assetId: usdc, amount: 10_000n * ONE }]);
console.log("ok  lender supplies 10000 USDC");
const borrowed = await new BlendPool(chainFor(borrower), pool).submit(borrower.publicKey(), [
  { type: RequestType.SupplyCollateral, assetId: fund, amount: 1_000n * ONE },
  { type: RequestType.Borrow, assetId: usdc, amount: 800n * ONE },
]);
log.push({ step: "borrow 800 USDC against 1000 FUND", hash: borrowed.hash });
const before = await operatorPool.health(borrower.publicKey());
console.log(`ok  borrower health factor ${before.healthFactor}`);

// An 8% fall is larger than the 2% breaker: the signed report is refused and the
// admin has to confirm it with force_nav.
const shocked = (ONE * 92n) / 100n;
await sleep(6_000);
if ((await publish(shocked)) !== "exceeds-max-change") throw new Error("breaker did not apply");
await invoke(operator, oracle, "force_nav", [
  stellarAsset(fund),
  i128(shocked),
  u64(await operatorChain.networkTime()),
]);
await invoke(operator, redeemer, "set_nav", [i128(shocked)]);
const after = await operatorPool.health(borrower.publicKey());
console.log(`ok  borrower health factor after the shock ${after.healthFactor}`);

// ---------------------------------------------------------------- keeper

const balance = async (token: string, who: string) =>
  (await operatorChain.read(token, "balance", [address(who)])) as bigint;
const capital = await balance(usdc, liquidator);

let liquidation: Extract<KeeperAction, { type: "liquidated" }> | undefined;
let last = "";
const keeper = new Keeper({
  pool: operatorPool,
  liquidator: new Liquidator(operatorChain, liquidator, op),
  latestLedger: () => operatorChain.latestLedger(),
  users: () => [borrower.publicKey()],
  minProfit: 1n,
  onAction: (action) => {
    const line = JSON.stringify(action, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    if (line !== last) console.log(`keeper ${line}`);
    last = line;
    if (action.type === "liquidated") liquidation = action;
  },
});
const deadline = Date.now() + 45 * 60_000;
while (!liquidation) {
  if (Date.now() > deadline) throw new Error("no liquidation within 45 minutes");
  await keeper.tick();
  if (!liquidation) await sleep(15_000);
}
log.push({ step: "keeper liquidation (fill, repay, withdraw, redeem)", hash: liquidation.hash });

const profit = (await balance(usdc, liquidator)) - capital;
const leftover = await balance(fund, liquidator);
const positions = await operatorPool.positions(liquidator);
if (profit !== liquidation.profit || leftover !== 0n || positions.liabilities.size !== 0) {
  throw new Error(`unexpected end state: profit ${profit}, FUND left ${leftover}`);
}
console.log(`ok  liquidator gained ${profit} USDC units and holds no FUND and no debt`);

await writeFile(
  record,
  `${JSON.stringify(
    {
      network: networkPassphrase,
      contracts: { oracle, pool, liquidator, redeemer, backstop, factory, fund, usdc, blnd },
      accounts: { operator: op, borrower: borrower.publicKey() },
      healthFactor: { before: before.healthFactor, afterShock: after.healthFactor },
      profit: profit.toString(),
      transactions: log,
    },
    null,
    2,
  )}\n`,
);
console.log(`wrote ${record}`);
