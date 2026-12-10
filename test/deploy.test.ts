import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair, Networks, scValToNative, StrKey } from "@stellar/stellar-sdk";
import {
  deriveContractId,
  encodeBackstopConstructorArgs,
  encodeNavOracleConstructorArgs,
  encodePoolDeployArgs,
  encodePoolFactoryConstructorArgs,
  loadDeploymentState,
  runStep,
  saveDeploymentState,
  type DeploymentState,
} from "../src/deploy.js";

describe("deriveContractId", () => {
  const deployer = Keypair.random().publicKey();
  const saltA = Buffer.alloc(32, 0x11);
  const saltB = Buffer.alloc(32, 0x22);

  it("derives a deterministic valid Stellar contract ID", () => {
    const id1 = deriveContractId(deployer, saltA, Networks.TESTNET);
    const id2 = deriveContractId(deployer, saltA, Networks.TESTNET);
    expect(id1).toBe(id2);
    expect(StrKey.isValidContract(id1)).toBe(true);
  });

  it("changes when salt, deployer, or network passphrase changes", () => {
    const base = deriveContractId(deployer, saltA, Networks.TESTNET);
    expect(deriveContractId(deployer, saltB, Networks.TESTNET)).not.toBe(base);
    expect(deriveContractId(Keypair.random().publicKey(), saltA, Networks.TESTNET)).not.toBe(base);
    expect(deriveContractId(deployer, saltA, Networks.FUTURENET)).not.toBe(base);
  });

  it("rejects non-32-byte salts", () => {
    expect(() => deriveContractId(deployer, Buffer.alloc(16), Networks.TESTNET)).toThrow(
      /32 bytes/,
    );
  });
});

describe("constructor & pool argument encoding", () => {
  const mkContract = (byte: number) => StrKey.encodeContract(Buffer.alloc(32, byte));
  const admin = Keypair.random().publicKey();

  it("encodes backstop constructor args in contract order", () => {
    const comet = mkContract(1);
    const emitter = mkContract(2);
    const blnd = mkContract(3);
    const usdc = mkContract(4);
    const factory = mkContract(5);
    const args = encodeBackstopConstructorArgs({ comet, emitter, blnd, usdc, factory });
    expect(args).toHaveLength(6);
    expect(args.map((v) => scValToNative(v))).toEqual([comet, emitter, blnd, usdc, factory, []]);
  });

  it("encodes pool factory constructor struct", () => {
    const backstop = mkContract(6);
    const blnd = mkContract(7);
    const poolHash = Buffer.alloc(32, 0xab);
    const [arg] = encodePoolFactoryConstructorArgs({ backstop, blnd, poolHash });
    const decoded = scValToNative(arg!) as { backstop: string; blnd_id: string; pool_hash: Buffer };
    expect(decoded.backstop).toBe(backstop);
    expect(decoded.blnd_id).toBe(blnd);
    expect(Buffer.from(decoded.pool_hash)).toEqual(poolHash);
  });

  it("encodes pool deploy args", () => {
    const oracle = mkContract(8);
    const salt = Buffer.alloc(32, 0x33);
    const args = encodePoolDeployArgs({
      admin,
      name: "ballast-demo",
      salt,
      oracle,
      backstopTakeRate: 1_000_000,
      maxPositions: 4,
      minCollateral: 10_000_000n,
    });
    expect(args).toHaveLength(7);
    expect(scValToNative(args[0]!)).toBe(admin);
    expect(scValToNative(args[1]!)).toBe("ballast-demo");
    expect(Buffer.from(scValToNative(args[2]!) as Uint8Array)).toEqual(salt);
    expect(scValToNative(args[3]!)).toBe(oracle);
    expect(scValToNative(args[4]!)).toBe(1_000_000);
    expect(scValToNative(args[5]!)).toBe(4);
    expect(scValToNative(args[6]!)).toBe(10_000_000n);
  });

  it("encodes nav_oracle constructor struct", () => {
    const issuerKey = Keypair.random().rawPublicKey();
    const [arg] = encodeNavOracleConstructorArgs({
      admin,
      issuerKey,
      baseSymbol: "USD",
      decimals: 7,
      resolution: 86_400,
      maxAge: 72_000n,
      hardMaxAge: 86_400n,
      maxChangeBps: 200,
      haircutBps: 100,
    });
    const decoded = scValToNative(arg!) as Record<string, unknown>;
    expect(decoded.admin).toBe(admin);
    expect(decoded.decimals).toBe(7);
    expect(decoded.max_age).toBe(72_000n);
    expect(decoded.haircut_bps).toBe(100);
  });
});

describe("resumable deployment state", () => {
  it("returns undefined for missing file and round-trips saved state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ballast-deploy-"));
    try {
      const file = join(dir, "state.json");
      expect(await loadDeploymentState(file)).toBeUndefined();

      const state: DeploymentState = {
        network: Networks.TESTNET,
        contracts: { pool: StrKey.encodeContract(Buffer.alloc(32, 9)) },
        accounts: { operator: Keypair.random().publicKey() },
        completedSteps: ["accounts:fund"],
        transactions: [{ step: "create pool", hash: "abc123" }],
      };
      await saveDeploymentState(file, state);
      const reloaded = await loadDeploymentState(file);
      expect(reloaded).toEqual(state);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips completed steps and records newly completed ones", async () => {
    const state: DeploymentState = {
      network: Networks.TESTNET,
      contracts: {},
      accounts: {},
      completedSteps: ["step:a"],
      transactions: [],
    };
    let ranA = 0;
    let ranB = 0;
    let saved = 0;
    await runStep(
      state,
      "step:a",
      async () => {
        ranA++;
      },
      async () => {
        saved++;
      },
    );
    await runStep(
      state,
      "step:b",
      async () => {
        ranB++;
        return 42;
      },
      async () => {
        saved++;
      },
    );
    expect(ranA).toBe(0);
    expect(ranB).toBe(1);
    expect(saved).toBe(1);
    expect(state.completedSteps).toEqual(["step:a", "step:b"]);
  });
});
