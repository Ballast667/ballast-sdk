import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { signNav, type NavOracle } from "../src/oracle.js";
import { fetchHttpFeed, pollHttpFeed, Relayer, type RelayResult } from "../src/relayer.js";

const ORACLE = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const ASSET = "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ";

function makeFakeOracle(): NavOracle {
  return {
    contractId: ORACLE,
    latestRecord: vi.fn().mockResolvedValue(null),
    maxChangeBps: vi.fn().mockResolvedValue(500),
    pushNav: vi.fn().mockResolvedValue({ hash: "fake-tx-hash", value: undefined }),
  } as unknown as NavOracle;
}

describe("HTTP NAV feed adapter", () => {
  const issuer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));

  function makeSignedFeedJson(nav = 10000000n, timestamp = 1_700_000_000n, badSig = false): string {
    const sig = signNav(issuer, { oracleId: ORACLE, assetId: ASSET, nav, timestamp });
    if (badSig) sig[0] = (sig[0] ?? 0) ^ 0xff;
    return JSON.stringify([
      {
        assetId: ASSET,
        nav: nav.toString(),
        timestamp: timestamp.toString(),
        signature: Buffer.from(sig).toString("hex"),
      },
    ]);
  }

  it("fetches, parses, and relays a valid signed feed over HTTP without network access", async () => {
    const payload = makeSignedFeedJson();
    const fakeFetch: typeof fetch = async () =>
      new Response(payload, { status: 200, headers: { "content-type": "application/json" } });

    const reports = await fetchHttpFeed({
      url: "https://issuer.example/nav.json",
      fetchImpl: fakeFetch,
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]?.nav).toBe(10000000n);

    const relayer = new Relayer({
      oracle: makeFakeOracle(),
      issuer: issuer.publicKey(),
      now: () => 1_700_000_010n,
    });
    const results = await relayer.relay(reports);
    expect(results[0]?.status).toBe("pushed");
  });

  it("keeps signature verification mandatory on HTTP-fetched reports", async () => {
    const payload = makeSignedFeedJson(10000000n, 1_700_000_000n, true);
    const fakeFetch: typeof fetch = async () =>
      new Response(payload, { status: 200, headers: { "content-type": "application/json" } });

    const reports = await fetchHttpFeed({
      url: "https://issuer.example/nav.json",
      fetchImpl: fakeFetch,
    });
    const relayer = new Relayer({
      oracle: makeFakeOracle(),
      issuer: issuer.publicKey(),
      now: () => 1_700_000_010n,
    });
    const results = await relayer.relay(reports);
    expect(results[0]?.status).toBe("bad-signature");
  });

  it("aborts and throws on request timeout", async () => {
    const fakeFetch: typeof fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });

    await expect(
      fetchHttpFeed({
        url: "https://issuer.example/slow",
        timeoutMs: 25,
        fetchImpl: fakeFetch,
      }),
    ).rejects.toThrow(/timed out/i);
  });

  it("rejects oversized responses via Content-Length and streaming byte limit", async () => {
    const fakeHeaderOversize: typeof fetch = async () =>
      new Response("[]", { status: 200, headers: { "content-length": "999999" } });

    await expect(
      fetchHttpFeed({
        url: "https://issuer.example/big-header",
        maxBytes: 1024,
        fetchImpl: fakeHeaderOversize,
      }),
    ).rejects.toThrow(/maxBytes/i);

    const bigBody = "x".repeat(2048);
    const fakeStreamOversize: typeof fetch = async () => new Response(bigBody, { status: 200 });

    await expect(
      fetchHttpFeed({
        url: "https://issuer.example/big-body",
        maxBytes: 512,
        fetchImpl: fakeStreamOversize,
      }),
    ).rejects.toThrow(/maxBytes/i);
  });

  it("rejects malformed JSON and non-200 HTTP responses", async () => {
    const fakeMalformed: typeof fetch = async () =>
      new Response("{not valid json", { status: 200 });
    await expect(
      fetchHttpFeed({ url: "https://issuer.example/bad-json", fetchImpl: fakeMalformed }),
    ).rejects.toThrow();

    const fake500: typeof fetch = async () =>
      new Response("upstream error", { status: 503, statusText: "Service Unavailable" });
    await expect(
      fetchHttpFeed({ url: "https://issuer.example/down", fetchImpl: fake500 }),
    ).rejects.toThrow(/503/);
  });

  it("applies exponential back-off on failure and resets on success", async () => {
    const ac = new AbortController();
    const delays: number[] = [];
    const seenResults: RelayResult[][] = [];
    let attempt = 0;

    const fakeFetch: typeof fetch = async () => {
      attempt += 1;
      if (attempt <= 2) {
        return new Response("err", { status: 500, statusText: "Internal Server Error" });
      }
      return new Response(makeSignedFeedJson(10000000n, 1_700_000_000n), { status: 200 });
    };

    const relayer = new Relayer({
      oracle: makeFakeOracle(),
      issuer: issuer.publicKey(),
      now: () => 1_700_000_010n,
    });

    await pollHttpFeed(relayer, {
      url: "https://issuer.example/nav.json",
      fetchImpl: fakeFetch,
      intervalMs: 5000,
      initialBackoffMs: 100,
      maxBackoffMs: 1000,
      backoffFactor: 2,
      signal: ac.signal,
      sleep: async (ms) => {
        delays.push(ms);
        if (attempt >= 3) ac.abort();
      },
      onResults: (res) => seenResults.push(res),
    });

    expect(delays).toEqual([100, 200, 5000]);
    expect(seenResults).toHaveLength(1);
    expect(seenResults[0]?.[0]?.status).toBe("pushed");
  });
});
