/** Minimal Soroban RPC access. Everything else depends on the `Chain` interface. */
import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  rpc,
  scValToNative,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

/**
 * How many ledgers a submitted transaction stays valid (about 5 minutes). The
 * bound is a ledger number, not a time, so a local clock that is behind or ahead
 * of the network cannot make a transaction expire before it is sent.
 */
export const TX_VALID_LEDGERS = 60;

export interface InvokeResult {
  hash: string;
  value: unknown;
}

export interface Chain {
  /** Simulate a call and return the decoded result. Never submits anything. */
  read(contractId: string, method: string, args?: xdr.ScVal[]): Promise<unknown>;
  /** Simulate, sign and submit a call. */
  invoke(contractId: string, method: string, args?: xdr.ScVal[]): Promise<InvokeResult>;
  latestLedger(): Promise<number>;
}

export class ContractCallError extends Error {
  /** Contract error code when the failure carried `Error(Contract, #N)`. */
  readonly code: number | null;

  constructor(
    readonly method: string,
    detail: string,
  ) {
    super(`${method} failed: ${detail}`);
    this.name = "ContractCallError";
    this.code = parseContractErrorCode(detail);
  }
}

export function parseContractErrorCode(message: string): number | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

export interface RpcChainOptions {
  rpcUrl: string;
  networkPassphrase: string;
  /** Needed only for `invoke`. */
  signer?: Keypair;
  /** Allow plain-HTTP RPC (local Quickstart only). */
  allowHttp?: boolean;
}

export class RpcChain implements Chain {
  private readonly server: rpc.Server;
  private readonly passphrase: string;
  private readonly signer: Keypair | undefined;
  private readonly readSource = Keypair.random().publicKey();

  constructor(options: RpcChainOptions) {
    this.server = new rpc.Server(options.rpcUrl, { allowHttp: options.allowHttp ?? false });
    this.passphrase = options.networkPassphrase;
    this.signer = options.signer;
    if (this.signer && this.passphrase === Networks.PUBLIC) {
      throw new Error("Ballast is unaudited: signing on the public network is disabled");
    }
  }

  private build(
    source: Account,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    maxLedger?: number,
  ) {
    const builder = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: this.passphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(TimeoutInfinite);
    if (maxLedger !== undefined) builder.setLedgerbounds(0, maxLedger);
    return builder.build();
  }

  async read(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
    const source = new Account(this.signer?.publicKey() ?? this.readSource, "0");
    const sim = await this.server.simulateTransaction(this.build(source, contractId, method, args));
    if (rpc.Api.isSimulationError(sim)) throw new ContractCallError(method, sim.error);
    return sim.result ? scValToNative(sim.result.retval) : undefined;
  }

  async invoke(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<InvokeResult> {
    if (!this.signer) throw new Error("RpcChain was created without a signer");
    const [account, latest] = await Promise.all([
      this.server.getAccount(this.signer.publicKey()),
      this.latestLedger(),
    ]);
    const tx = this.build(account, contractId, method, args, latest + TX_VALID_LEDGERS);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new ContractCallError(method, sim.error);
    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(this.signer);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      const result = sent.errorResult ? `: ${JSON.stringify(sent.errorResult)}` : "";
      throw new ContractCallError(method, `submission rejected (${sent.status}${result})`);
    }
    const done = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new ContractCallError(method, `transaction ${sent.hash} ended as ${done.status}`);
    }
    return {
      hash: sent.hash,
      value: done.returnValue ? scValToNative(done.returnValue) : undefined,
    };
  }

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  /** Close time of the latest ledger in Unix seconds: the clock contracts see. */
  async networkTime(): Promise<bigint> {
    return BigInt((await this.server.getLatestLedger()).closeTime);
  }
}
