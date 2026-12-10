/** Reusable Soroban contract deployment, Blend v2 setup, and resumable state helpers. */
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { RpcChain, TX_VALID_LEDGERS } from "./chain.js";
import { reserveConfigScVal } from "./pool.js";
import * as scval from "./scval.js";

const { address, bytes, i128, otherAsset, str, struct, u32, u64, vec } = scval;

export interface DeploymentContracts {
  comet?: string;
  emitter?: string;
  backstop?: string;
  factory?: string;
  oracle?: string;
  pool?: string;
  redeemer?: string;
  liquidator?: string;
  fund?: string;
  usdc?: string;
  blnd?: string;
}

export interface DeploymentState {
  network: string;
  contracts: DeploymentContracts;
  accounts: Record<string, string>;
  completedSteps: string[];
  transactions: { step: string; hash: string }[];
  healthFactor?: { before: number; afterShock: number };
  profit?: string;
}

export interface BackstopConstructorParams {
  comet: string;
  emitter: string;
  blnd: string;
  usdc: string;
  factory: string;
  dropList?: xdr.ScVal[];
}

export interface PoolFactoryConstructorParams {
  backstop: string;
  blnd: string;
  poolHash: Buffer;
}

export interface PoolDeployParams {
  admin: string;
  name: string;
  salt: Buffer;
  oracle: string;
  backstopTakeRate: number;
  maxPositions: number;
  minCollateral: bigint;
}

export interface NavOracleDeployConfig {
  admin: string;
  issuerKey: Uint8Array;
  baseSymbol: string;
  decimals: number;
  resolution: number;
  maxAge: bigint;
  hardMaxAge: bigint;
  maxChangeBps: number;
  haircutBps: number;
}

export interface ReserveInitSpec {
  assetId: string;
  decimals: number;
  cFactor: number;
  lFactor: number;
}

/** Contract id that `createCustomContract` produces for a given deployer, 32-byte salt, and network. */
export function deriveContractId(
  deployer: string,
  salt: Buffer,
  networkPassphrase: string,
): string {
  if (salt.length !== 32) {
    throw new Error(`salt must be 32 bytes, got ${salt.length}`);
  }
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

export function encodeBackstopConstructorArgs(params: BackstopConstructorParams): xdr.ScVal[] {
  return [
    address(params.comet),
    address(params.emitter),
    address(params.blnd),
    address(params.usdc),
    address(params.factory),
    vec(params.dropList ?? []),
  ];
}

export function encodePoolFactoryConstructorArgs(
  params: PoolFactoryConstructorParams,
): xdr.ScVal[] {
  if (params.poolHash.length !== 32) {
    throw new Error(`poolHash must be 32 bytes, got ${params.poolHash.length}`);
  }
  return [
    struct({
      backstop: address(params.backstop),
      blnd_id: address(params.blnd),
      pool_hash: bytes(params.poolHash),
    }),
  ];
}

export function encodePoolDeployArgs(params: PoolDeployParams): xdr.ScVal[] {
  if (params.salt.length !== 32) {
    throw new Error(`salt must be 32 bytes, got ${params.salt.length}`);
  }
  return [
    address(params.admin),
    str(params.name),
    bytes(params.salt),
    address(params.oracle),
    u32(params.backstopTakeRate),
    u32(params.maxPositions),
    i128(params.minCollateral),
  ];
}

export function encodeNavOracleConstructorArgs(cfg: NavOracleDeployConfig): xdr.ScVal[] {
  if (cfg.issuerKey.length !== 32) {
    throw new Error(`issuerKey must be 32 bytes, got ${cfg.issuerKey.length}`);
  }
  return [
    struct({
      admin: address(cfg.admin),
      issuer_key: bytes(cfg.issuerKey),
      base: otherAsset(cfg.baseSymbol),
      decimals: u32(cfg.decimals),
      resolution: u32(cfg.resolution),
      max_age: u64(cfg.maxAge),
      hard_max_age: u64(cfg.hardMaxAge),
      max_change_bps: u32(cfg.maxChangeBps),
      haircut_bps: u32(cfg.haircutBps),
    }),
  ];
}

export async function loadDeploymentState(filePath: string): Promise<DeploymentState | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DeploymentState>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.network !== "string") {
      throw new Error(`invalid deployment state in ${filePath}`);
    }
    return {
      network: parsed.network,
      contracts: parsed.contracts ?? {},
      accounts: parsed.accounts ?? {},
      completedSteps: Array.isArray(parsed.completedSteps) ? parsed.completedSteps : [],
      transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      ...(parsed.healthFactor ? { healthFactor: parsed.healthFactor } : {}),
      ...(parsed.profit !== undefined ? { profit: parsed.profit } : {}),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export async function saveDeploymentState(filePath: string, state: DeploymentState): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/** Run a named deployment step once, skipping it if already recorded in `state.completedSteps`. */
export async function runStep<T>(
  state: DeploymentState,
  stepName: string,
  fn: () => Promise<T>,
  persist?: () => Promise<void>,
): Promise<T | undefined> {
  if (state.completedSteps.includes(stepName)) {
    return undefined;
  }
  const result = await fn();
  state.completedSteps.push(stepName);
  if (persist) await persist();
  return result;
}

export interface DeployerOptions {
  rpcUrl: string;
  networkPassphrase: string;
  operator: Keypair;
  allowHttp?: boolean;
  onTx?: (entry: { step: string; hash: string }) => void;
}

export class Deployer {
  readonly server: rpc.Server;
  readonly rpcUrl: string;
  readonly networkPassphrase: string;
  readonly operator: Keypair;
  private readonly allowHttp: boolean;
  private readonly onTx?: (entry: { step: string; hash: string }) => void;

  constructor(options: DeployerOptions) {
    this.rpcUrl = options.rpcUrl;
    this.networkPassphrase = options.networkPassphrase;
    this.operator = options.operator;
    this.allowHttp = options.allowHttp ?? false;
    this.server = new rpc.Server(options.rpcUrl, { allowHttp: this.allowHttp });
    this.onTx = options.onTx;
  }

  chainFor(signer: Keypair): RpcChain {
    return new RpcChain({
      rpcUrl: this.rpcUrl,
      networkPassphrase: this.networkPassphrase,
      signer,
      allowHttp: this.allowHttp,
    });
  }

  contractId(deployer: string, salt: Buffer): string {
    return deriveContractId(deployer, salt, this.networkPassphrase);
  }

  async send(
    signer: Keypair,
    step: string,
    operations: xdr.Operation[],
    contractOperation = false,
  ): Promise<unknown> {
    const [account, latest] = await Promise.all([
      this.server.getAccount(signer.publicKey()),
      this.server.getLatestLedger(),
    ]);
    const builder = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    });
    for (const operation of operations) builder.addOperation(operation);
    let tx = builder
      .setTimeout(TimeoutInfinite)
      .setLedgerbounds(0, latest.sequence + TX_VALID_LEDGERS)
      .build();
    if (contractOperation) tx = await this.server.prepareTransaction(tx);
    tx.sign(signer);
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === "ERROR") {
      throw new Error(`${step}: rejected on submission ${JSON.stringify(sent.errorResult)}`);
    }
    const done = await this.server.pollTransaction(sent.hash, { attempts: 40 });
    if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`${step}: transaction ${sent.hash} ended as ${done.status}`);
    }
    this.onTx?.({ step, hash: sent.hash });
    return done.returnValue ? scValToNative(done.returnValue) : undefined;
  }

  async invoke(
    signer: Keypair,
    contractId: string,
    method: string,
    args: xdr.ScVal[] = [],
    step = method,
  ): Promise<unknown> {
    const sent = await this.chainFor(signer).invoke(contractId, method, args);
    this.onTx?.({ step, hash: sent.hash });
    return sent.value;
  }

  async uploadWasm(wasmPath: string): Promise<Buffer> {
    const wasm = await readFile(wasmPath);
    const operation = Operation.uploadContractWasm({ wasm });
    await this.send(this.operator, `upload ${wasmPath.split("/").pop()}`, [operation], true);
    return createHash("sha256").update(wasm).digest();
  }

  async deployContract(
    step: string,
    wasmPath: string,
    constructorArgs: xdr.ScVal[] = [],
    salt: Buffer = randomBytes(32),
  ): Promise<string> {
    const wasmHash = await this.uploadWasm(wasmPath);
    const operation = Operation.createCustomContract({
      address: new Address(this.operator.publicKey()),
      wasmHash,
      salt,
      constructorArgs,
    });
    return (await this.send(this.operator, `deploy ${step}`, [operation], true)) as string;
  }
}

export interface BlendStackOptions {
  deployer: Deployer;
  tokenIssuer: Keypair;
  blendDir: string;
  blndContractId: string;
  usdcContractId: string;
  state: DeploymentState;
  persist?: () => Promise<void>;
  unit?: bigint;
}

/** Deploy Comet, Emitter, Backstop, and Pool Factory, resuming from `state` if partially complete. */
export async function deployBlendStack(opts: BlendStackOptions): Promise<{
  comet: string;
  emitter: string;
  backstop: string;
  factory: string;
}> {
  const { deployer, tokenIssuer, blendDir, blndContractId, usdcContractId, state, persist } = opts;
  const ONE = opts.unit ?? 10_000_000n;
  const op = deployer.operator.publicKey();

  if (!state.contracts.comet) {
    state.contracts.comet = await deployer.deployContract("comet", `${blendDir}/comet.wasm`);
    await persist?.();
  }
  const comet = state.contracts.comet;

  await runStep(
    state,
    "comet:init",
    async () => {
      await deployer.invoke(deployer.operator, comet, "init", [
        address(op),
        vec([address(blndContractId), address(usdcContractId)]),
        vec([i128(8_000_000), i128(2_000_000)]),
        vec([i128(1_000n * ONE), i128(25n * ONE)]),
        i128(30_000),
      ]);
      await deployer.invoke(deployer.operator, comet, "join_pool", [
        i128(199_900n * ONE),
        vec([i128(2_000_000n * ONE), i128(50_000n * ONE)]),
        address(op),
      ]);
    },
    persist,
  );

  if (!state.contracts.backstop || !state.contracts.factory || !state.contracts.emitter) {
    const backstopSalt = randomBytes(32);
    const factorySalt = randomBytes(32);
    const backstop = deployer.contractId(op, backstopSalt);
    const factory = deployer.contractId(op, factorySalt);

    const emitter = await deployer.deployContract("emitter", `${blendDir}/emitter.wasm`);
    await deployer.invoke(
      tokenIssuer,
      blndContractId,
      "set_admin",
      [address(emitter)],
      "make emitter the BLND admin",
    );
    await deployer.invoke(deployer.operator, emitter, "initialize", [
      address(blndContractId),
      address(backstop),
      address(comet),
    ]);
    await deployer.deployContract(
      "backstop",
      `${blendDir}/backstop.wasm`,
      encodeBackstopConstructorArgs({
        comet,
        emitter,
        blnd: blndContractId,
        usdc: usdcContractId,
        factory,
      }),
      backstopSalt,
    );
    const poolHash = await deployer.uploadWasm(`${blendDir}/pool.wasm`);
    await deployer.deployContract(
      "pool factory",
      `${blendDir}/pool_factory.wasm`,
      encodePoolFactoryConstructorArgs({ backstop, blnd: blndContractId, poolHash }),
      factorySalt,
    );
    state.contracts.emitter = emitter;
    state.contracts.backstop = backstop;
    state.contracts.factory = factory;
    await persist?.();
  }

  return {
    comet,
    emitter: state.contracts.emitter,
    backstop: state.contracts.backstop,
    factory: state.contracts.factory,
  };
}

export interface PoolSetupOptions {
  deployer: Deployer;
  factoryId: string;
  backstopId: string;
  oracleId: string;
  name: string;
  reserves: ReserveInitSpec[];
  backstopDeposit: bigint;
  state: DeploymentState;
  persist?: () => Promise<void>;
  backstopTakeRate?: number;
  maxPositions?: number;
  minCollateral?: bigint;
}

/** Deploy a Blend pool, configure reserves, deposit backstop, and activate the pool. */
export async function deployAndConfigurePool(opts: PoolSetupOptions): Promise<string> {
  const { deployer, factoryId, backstopId, oracleId, name, reserves, backstopDeposit, state } =
    opts;
  const op = deployer.operator.publicKey();

  if (!state.contracts.pool) {
    state.contracts.pool = (await deployer.invoke(
      deployer.operator,
      factoryId,
      "deploy",
      encodePoolDeployArgs({
        admin: op,
        name,
        salt: randomBytes(32),
        oracle: oracleId,
        backstopTakeRate: opts.backstopTakeRate ?? 1_000_000,
        maxPositions: opts.maxPositions ?? 4,
        minCollateral: opts.minCollateral ?? 10_000_000n,
      }),
      "create pool",
    )) as string;
    await opts.persist?.();
  }
  const pool = state.contracts.pool;

  await runStep(
    state,
    "pool:configure",
    async () => {
      for (const r of reserves) {
        await deployer.invoke(deployer.operator, pool, "queue_set_reserve", [
          address(r.assetId),
          reserveConfigScVal({ decimals: r.decimals, cFactor: r.cFactor, lFactor: r.lFactor }),
        ]);
        await deployer.invoke(deployer.operator, pool, "set_reserve", [address(r.assetId)]);
      }
      await deployer.invoke(deployer.operator, backstopId, "deposit", [
        address(op),
        address(pool),
        i128(backstopDeposit),
      ]);
      await deployer.invoke(deployer.operator, pool, "set_status", [u32(3)]);
      await deployer.invoke(deployer.operator, pool, "update_status");
    },
    opts.persist,
  );

  return pool;
}
