import {
  Account,
  Address,
  Keypair,
  Networks,
  rpc,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcChain, TX_VALID_LEDGERS } from "../src/chain.js";

const CONTRACT = Address.contract(Buffer.alloc(32, 1)).toString();
const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));

/** Replaces the RPC calls `invoke` makes and returns the transaction that was sent. */
function fakeRpc() {
  vi.spyOn(rpc.Server.prototype, "getAccount").mockResolvedValue(
    new Account(signer.publicKey(), "100"),
  );
  vi.spyOn(rpc.Server.prototype, "getLatestLedger").mockResolvedValue({
    id: "x",
    sequence: 500,
    protocolVersion: "30",
    closeTime: "1796000000",
  } as never);
  vi.spyOn(rpc.Server.prototype, "simulateTransaction").mockResolvedValue({
    _parsed: true,
    id: "1",
    latestLedger: 500,
    events: [],
    minResourceFee: "100",
    transactionData: new SorobanDataBuilder().setResources(1_000, 10, 20).setResourceFee(100n),
    result: { auth: [], retval: xdr.ScVal.scvU32(7) },
  } as unknown as rpc.Api.SimulateTransactionResponse);
  const sent: string[] = [];
  vi.spyOn(rpc.Server.prototype, "sendTransaction").mockImplementation(async (tx) => {
    sent.push(tx.toXDR());
    return { status: "PENDING", hash: "abc" } as rpc.Api.SendTransactionResponse;
  });
  vi.spyOn(rpc.Server.prototype, "pollTransaction").mockResolvedValue({
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    returnValue: xdr.ScVal.scvU32(7),
  } as never);
  return sent;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RpcChain", () => {
  it("bounds transactions by ledger number, not the local clock", async () => {
    const sent = fakeRpc();
    const chain = new RpcChain({
      rpcUrl: "https://rpc.invalid",
      networkPassphrase: Networks.TESTNET,
      signer,
    });
    const result = await chain.invoke(CONTRACT, "hello");
    expect(result).toEqual({ hash: "abc", value: 7 });
    const tx = TransactionBuilder.fromXDR(sent[0]!, Networks.TESTNET);
    expect("timeBounds" in tx && tx.timeBounds?.maxTime).toBe("0");
    expect("ledgerBounds" in tx && tx.ledgerBounds).toEqual({
      minLedger: 0,
      maxLedger: 500 + TX_VALID_LEDGERS,
    });
  });

  it("reads the network clock from the latest ledger", async () => {
    fakeRpc();
    const chain = new RpcChain({
      rpcUrl: "https://rpc.invalid",
      networkPassphrase: Networks.TESTNET,
    });
    expect(await chain.networkTime()).toBe(1_796_000_000n);
  });

  it("refuses to sign for the public network", () => {
    expect(
      () =>
        new RpcChain({ rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.PUBLIC, signer }),
    ).toThrow(/public network/);
  });
});
