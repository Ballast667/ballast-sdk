import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { buildNavMessage, signNav, verifyNav, type NavOracle } from "../src/oracle.js";
import { parseFeed, Relayer, type NavReport } from "../src/relayer.js";

// Same inputs as `nav_message_golden_vector` in ballast-contracts.
const ORACLE = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const ASSET = "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ";
const GOLDEN_MESSAGE =
  "0000001000000001000000050000000f000000086273745f6e617631000000120000000101010101010101010101010101010101010101010101010101010101010101010000001000000001000000020000000f000000075374656c6c617200000000120000000102020202020202020202020202020202020202020202020202020202020202020000000a0000000000000000000000000098c6b900000005000000006b0cc900";

const issuer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));

function report(nav: bigint, timestamp: bigint, signer = issuer): NavReport {
  const signature = signNav(signer, { oracleId: ORACLE, assetId: ASSET, nav, timestamp });
  return { assetId: ASSET, nav, timestamp, signature };
}

function fakeOracle(last: { price: bigint; timestamp: bigint } | null) {
  const pushNav = vi.fn().mockResolvedValue({ hash: "abc", value: undefined });
  const oracle = {
    contractId: ORACLE,
    latestRecord: vi.fn().mockResolvedValue(last),
    maxChangeBps: vi.fn().mockResolvedValue(200),
    pushNav,
  } as unknown as NavOracle;
  return { oracle, pushNav };
}

const relayer = (oracle: NavOracle) =>
  new Relayer({ oracle, issuer: issuer.publicKey(), now: () => 2_000n });

describe("NAV message", () => {
  it("matches the contract byte for byte", () => {
    expect(StrKey.isValidContract(ORACLE)).toBe(true);
    const message = buildNavMessage({
      oracleId: ORACLE,
      assetId: ASSET,
      nav: 10_012_345n,
      timestamp: 1_796_000_000n,
    });
    expect(message.toString("hex")).toBe(GOLDEN_MESSAGE);
  });

  it("verifies only the exact signed fields", () => {
    const fields = { oracleId: ORACLE, assetId: ASSET, nav: 100n, timestamp: 5n };
    const signature = signNav(issuer, fields);
    expect(verifyNav(issuer.publicKey(), fields, signature)).toBe(true);
    expect(verifyNav(issuer.publicKey(), { ...fields, nav: 101n }, signature)).toBe(false);
    expect(verifyNav(Keypair.random().publicKey(), fields, signature)).toBe(false);
    expect(verifyNav(issuer.publicKey(), fields, signature.subarray(0, 10))).toBe(false);
  });
});

describe("Relayer", () => {
  it("pushes a valid report", async () => {
    const { oracle, pushNav } = fakeOracle({ price: 1_000n, timestamp: 100n });
    const [result] = await relayer(oracle).relay([report(1_010n, 200n)]);
    expect(result?.status).toBe("pushed");
    expect(pushNav).toHaveBeenCalledOnce();
  });

  it.each([
    ["bad-signature", report(1_000n, 200n, Keypair.random())],
    ["not-newer", report(1_000n, 100n)],
    ["from-future", report(1_000n, 2_061n)],
    ["exceeds-max-change", report(1_021n, 200n)],
  ])("rejects with %s without submitting", async (status, input) => {
    const { oracle, pushNav } = fakeOracle({ price: 1_000n, timestamp: 100n });
    const [result] = await relayer(oracle).relay([input]);
    expect(result?.status).toBe(status);
    expect(pushNav).not.toHaveBeenCalled();
  });

  it("can use an asynchronous clock such as the network's", async () => {
    const { oracle } = fakeOracle(null);
    const networkClock = new Relayer({
      oracle,
      issuer: issuer.publicKey(),
      now: () => Promise.resolve(3_000n),
    });
    // 2_100 is "from the future" for a local clock at 2_000, not for a network at 3_000.
    expect((await relayer(oracle).relay([report(1_000n, 2_100n)]))[0]?.status).toBe("from-future");
    expect((await networkClock.relay([report(1_000n, 2_100n)]))[0]?.status).toBe("pushed");
  });

  it("reports a submission failure and keeps going", async () => {
    const { oracle, pushNav } = fakeOracle(null);
    pushNav.mockRejectedValueOnce(new Error("rpc down"));
    const results = await relayer(oracle).relay([report(1_000n, 300n), report(1_000n, 200n)]);
    expect(results.map((r) => [r.report.timestamp, r.status])).toEqual([
      [200n, "failed"],
      [300n, "pushed"],
    ]);
  });
});

describe("parseFeed", () => {
  it("parses integer strings and hex signatures", () => {
    const signature = "ab".repeat(64);
    const [r] = parseFeed(
      JSON.stringify([{ assetId: ASSET, nav: "10000000", timestamp: 1700000000, signature }]),
    );
    expect(r?.nav).toBe(10_000_000n);
    expect(r?.signature).toHaveLength(64);
  });

  it.each([
    ["{}", /array/],
    [
      JSON.stringify([{ assetId: ASSET, nav: 1.5, timestamp: 1, signature: "ab".repeat(64) }]),
      /nav/,
    ],
    [JSON.stringify([{ assetId: ASSET, nav: 1, timestamp: 1, signature: "zz" }]), /signature/],
  ])("rejects %s", (input, error) => {
    expect(() => parseFeed(input)).toThrow(error);
  });
});
