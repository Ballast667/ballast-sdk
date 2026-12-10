/**
 * The whole Ballast flow on Stellar testnet, from nothing:
 *
 *  1. create throwaway accounts (Friendbot) and a permissioned fund asset,
 *  2. deploy a private Blend v2 instance, the Ballast contracts and a pool,
 *  3. open a borrow position, drop the NAV,
 *  4. let the keeper open the auction and liquidate it through redemption.
 *
 * Keys exist only in memory. Prints the plan and exits unless DRY_RUN=0.
 * Set RESUME=1 with an existing DEPLOYMENT_FILE to resume an interrupted run.
 * A full run takes about 25 minutes, most of it waiting for the Dutch auction.
 */
import {
  Asset,
  AuthRequiredFlag,
  AuthRevocableFlag,
  Keypair,
  Networks,
  Operation,
} from "@stellar/stellar-sdk";
import {
  BlendPool,
  Deployer,
  deployAndConfigurePool,
  deployBlendStack,
  encodeNavOracleConstructorArgs,
  Keeper,
  Liquidator,
  loadDeploymentState,
  NavOracle,
  Relayer,
  RequestType,
  runStep,
  saveDeploymentState,
  scval,
  signNav,
  type DeploymentState,
  type KeeperAction,
} from "../src/index.js";

const { address, bool, i128, stellarAsset, u32, u64 } = scval;

const ONE = 10_000_000n;
const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const friendbot = process.env.FRIENDBOT_URL ?? "https://friendbot.stellar.org";
const networkPassphrase = Networks.TESTNET;
const wasmDir = process.env.WASM_DIR ?? "../ballast-contracts/target/wasm32v1-none/release";
const blendDir = process.env.BLEND_WASM_DIR ?? "../ballast-contracts/tests/e2e/blend-wasm";
const record = process.env.DEPLOYMENT_FILE ?? "testnet-deployment.json";
const resume = process.env.RESUME === "1";

if (process.env.DRY_RUN !== "0") {
  console.log(`Plan (set DRY_RUN=0 to run on testnet via ${rpcUrl}):
  accounts : fund issuer, token issuer, operator/keeper, borrower (Friendbot)
  assets   : FUND (AUTH_REQUIRED), USDC, BLND, each with its Stellar Asset Contract
  Blend v2 : comet, emitter, backstop, pool factory, pool   (WASM from ${blendDir})
  Ballast  : nav_oracle, liquidator, mock_redeemer          (WASM from ${wasmDir})
  scenario : borrow 800 USDC against 1000 FUND, NAV -8%, auction, liquidate, redeem`);
  process.exit(0);
}

const fundIssuer = process.env.FUND_ISSUER_SECRET
  ? Keypair.fromSecret(process.env.FUND_ISSUER_SECRET)
  : Keypair.random();
const tokenIssuer = process.env.TOKEN_ISSUER_SECRET
  ? Keypair.fromSecret(process.env.TOKEN_ISSUER_SECRET)
  : Keypair.random();
const operator = process.env.OPERATOR_SECRET
  ? Keypair.fromSecret(process.env.OPERATOR_SECRET)
  : Keypair.random();
const borrower = process.env.BORROWER_SECRET
  ? Keypair.fromSecret(process.env.BORROWER_SECRET)
  : Keypair.random();
/** The issuer's NAV signing key, separate from its Stellar account. */
const navKey = process.env.NAV_KEY_SECRET
  ? Keypair.fromSecret(process.env.NAV_KEY_SECRET)
  : Keypair.random();

const op = operator.publicKey();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const loaded = resume ? await loadDeploymentState(record) : undefined;
const state: DeploymentState = loaded ?? {
  network: networkPassphrase,
  contracts: {},
  accounts: { operator: op, borrower: borrower.publicKey() },
  completedSteps: [],
  transactions: [],
};
const persist = () => saveDeploymentState(record, state);

const deployer = new Deployer({
  rpcUrl,
  networkPassphrase,
  operator,
  onTx: (entry) => {
    state.transactions.push(entry);
    console.log(`ok  ${entry.step}`);
  },
});

// ---------------------------------------------------------------- accounts and assets

await runStep(
  state,
  "accounts:fund",
  async () => {
    for (const account of [fundIssuer, tokenIssuer, operator, borrower]) {
      const response = await fetch(`${friendbot}?addr=${account.publicKey()}`);
      if (!response.ok) throw new Error(`friendbot failed with ${response.status}`);
    }
    console.log("ok  accounts funded");
  },
  persist,
);

const fundAsset = new Asset("FUND", fundIssuer.publicKey());
const usdcAsset = new Asset("USDC", tokenIssuer.publicKey());
const blndAsset = new Asset("BLND", tokenIssuer.publicKey());

await runStep(
  state,
  "assets:issue",
  async () => {
    await deployer.send(fundIssuer, "set AUTH_REQUIRED and AUTH_REVOCABLE", [
      Operation.setOptions({ setFlags: AuthRequiredFlag | AuthRevocableFlag }),
    ]);
    await deployer.send(operator, "operator trustlines", [
      Operation.changeTrust({ asset: usdcAsset }),
      Operation.changeTrust({ asset: blndAsset }),
    ]);
    await deployer.send(borrower, "borrower trustlines", [
      Operation.changeTrust({ asset: usdcAsset }),
      Operation.changeTrust({ asset: fundAsset }),
    ]);
    await deployer.send(fundIssuer, "authorize borrower and issue FUND", [
      Operation.setTrustLineFlags({
        trustor: borrower.publicKey(),
        asset: fundAsset,
        flags: { authorized: true },
      }),
      Operation.payment({ destination: borrower.publicKey(), asset: fundAsset, amount: "1000" }),
    ]);
    await deployer.send(tokenIssuer, "issue USDC and BLND", [
      Operation.payment({ destination: op, asset: usdcAsset, amount: "100000" }),
      Operation.payment({ destination: op, asset: blndAsset, amount: "2001000" }),
    ]);
    for (const asset of [fundAsset, usdcAsset, blndAsset]) {
      const operation = Operation.createStellarAssetContract({ asset });
      await deployer.send(operator, `deploy ${asset.getCode()} asset contract`, [operation], true);
    }
    state.contracts.fund = fundAsset.contractId(networkPassphrase);
    state.contracts.usdc = usdcAsset.contractId(networkPassphrase);
    state.contracts.blnd = blndAsset.contractId(networkPassphrase);
  },
  persist,
);

const fund = state.contracts.fund ?? fundAsset.contractId(networkPassphrase);
const usdc = state.contracts.usdc ?? usdcAsset.contractId(networkPassphrase);
const blnd = state.contracts.blnd ?? blndAsset.contractId(networkPassphrase);

// ---------------------------------------------------------------- Blend v2

const { backstop, factory } = await deployBlendStack({
  deployer,
  tokenIssuer,
  blendDir,
  blndContractId: blnd,
  usdcContractId: usdc,
  state,
  persist,
  unit: ONE,
});

// ---------------------------------------------------------------- Ballast and the pool

if (!state.contracts.oracle) {
  state.contracts.oracle = await deployer.deployContract(
    "nav_oracle",
    `${wasmDir}/nav_oracle.wasm`,
    encodeNavOracleConstructorArgs({
      admin: op,
      issuerKey: navKey.rawPublicKey(),
      baseSymbol: "USD",
      decimals: 7,
      resolution: 86_400,
      maxAge: 72_000n,
      hardMaxAge: 86_400n,
      maxChangeBps: 200,
      haircutBps: 100,
    }),
  );
  await persist();
}
const oracle = state.contracts.oracle;

await runStep(
  state,
  "oracle:assets",
  async () => {
    await deployer.invoke(operator, oracle, "add_asset", [stellarAsset(fund)]);
    await deployer.invoke(operator, oracle, "add_pegged_asset", [stellarAsset(usdc)]);
  },
  persist,
);

const pool = await deployAndConfigurePool({
  deployer,
  factoryId: factory,
  backstopId: backstop,
  oracleId: oracle,
  name: "ballast-demo",
  reserves: [
    { assetId: fund, decimals: 7, cFactor: 9_000_000, lFactor: 9_000_000 },
    { assetId: usdc, decimals: 7, cFactor: 9_000_000, lFactor: 9_500_000 },
  ],
  backstopDeposit: 50_000n * ONE,
  state,
  persist,
});

if (!state.contracts.redeemer) {
  state.contracts.redeemer = await deployer.deployContract(
    "mock_redeemer",
    `${wasmDir}/mock_redeemer.wasm`,
    [address(op), address(fund), address(usdc), i128(ONE), u32(0)],
  );
  await persist();
}
const redeemer = state.contracts.redeemer;

if (!state.contracts.liquidator) {
  state.contracts.liquidator = await deployer.deployContract(
    "liquidator",
    `${wasmDir}/liquidator.wasm`,
    [address(op), address(pool), address(usdc)],
  );
  await persist();
}
const liquidator = state.contracts.liquidator;

await runStep(
  state,
  "ballast:wire",
  async () => {
    await deployer.invoke(operator, liquidator, "set_keeper", [address(op), bool(true)]);
    await deployer.invoke(operator, liquidator, "set_redeemer", [address(fund), address(redeemer)]);
    for (const holder of [pool, liquidator, redeemer]) {
      await deployer.invoke(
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
      await deployer.invoke(operator, usdc, "transfer", [
        address(op),
        address(holder),
        i128(amount * ONE),
      ]);
    }
  },
  persist,
);

// ---------------------------------------------------------------- position and shock

const operatorChain = deployer.chainFor(operator);
const navOracle = new NavOracle(operatorChain, oracle);
const relayer = new Relayer({
  oracle: navOracle,
  issuer: navKey.publicKey(),
  now: () => operatorChain.networkTime(),
});

async function publish(nav: bigint) {
  const timestamp = await operatorChain.networkTime();
  const signature = signNav(navKey, { oracleId: oracle, assetId: fund, nav, timestamp });
  const [result] = await relayer.relay([{ assetId: fund, nav, timestamp, signature }]);
  console.log(`ok  relay NAV ${nav}: ${result!.status}`);
  if (result!.status === "pushed") {
    state.transactions.push({ step: `push_nav ${nav}`, hash: result!.detail! });
  }
  return result!.status;
}

if ((await publish(ONE)) !== "pushed") throw new Error("first NAV was not accepted");
const operatorPool = new BlendPool(operatorChain, pool);
await operatorPool.submit(op, [{ type: RequestType.Supply, assetId: usdc, amount: 10_000n * ONE }]);
console.log("ok  lender supplies 10000 USDC");
const borrowed = await new BlendPool(deployer.chainFor(borrower), pool).submit(
  borrower.publicKey(),
  [
    { type: RequestType.SupplyCollateral, assetId: fund, amount: 1_000n * ONE },
    { type: RequestType.Borrow, assetId: usdc, amount: 800n * ONE },
  ],
);
state.transactions.push({ step: "borrow 800 USDC against 1000 FUND", hash: borrowed.hash });
const before = await operatorPool.health(borrower.publicKey());
console.log(`ok  borrower health factor ${before.healthFactor}`);

const shocked = (ONE * 92n) / 100n;
await sleep(6_000);
if ((await publish(shocked)) !== "exceeds-max-change") throw new Error("breaker did not apply");
await deployer.invoke(operator, oracle, "force_nav", [
  stellarAsset(fund),
  i128(shocked),
  u64(await operatorChain.networkTime()),
]);
await deployer.invoke(operator, redeemer, "set_nav", [i128(shocked)]);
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
state.transactions.push({
  step: "keeper liquidation (fill, repay, withdraw, redeem)",
  hash: liquidation.hash,
});

const profit = (await balance(usdc, liquidator)) - capital;
const leftover = await balance(fund, liquidator);
const positions = await operatorPool.positions(liquidator);
if (profit !== liquidation.profit || leftover !== 0n || positions.liabilities.size !== 0) {
  throw new Error(`unexpected end state: profit ${profit}, FUND left ${leftover}`);
}
console.log(`ok  liquidator gained ${profit} USDC units and holds no FUND and no debt`);

state.healthFactor = { before: before.healthFactor, afterShock: after.healthFactor };
state.profit = profit.toString();
await persist();
console.log(`wrote ${record}`);
