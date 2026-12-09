/**
 * Verifies issuer-signed NAV reports off chain and pushes the valid ones.
 * The contract re-checks everything; these checks avoid paying for doomed
 * transactions and surface problems early.
 */
import type { NavOracle } from "./oracle.js";
import { verifyNav } from "./oracle.js";

export interface NavReport {
  assetId: string;
  nav: bigint;
  timestamp: bigint;
  signature: Uint8Array;
}

export type RelayStatus =
  "pushed" | "bad-signature" | "not-newer" | "from-future" | "exceeds-max-change" | "failed";

export interface RelayResult {
  report: NavReport;
  status: RelayStatus;
  detail?: string;
}

/**
 * Parse a JSON feed: `[{"assetId","nav","timestamp","signature"}]`, where `nav`
 * and `timestamp` are integer strings (or safe integers) and `signature` is hex.
 */
export function parseFeed(json: string): NavReport[] {
  const data: unknown = JSON.parse(json);
  if (!Array.isArray(data)) throw new Error("feed must be a JSON array");
  return data.map((item: unknown, i) => {
    const r = item as Record<string, unknown>;
    const { assetId, signature } = r;
    if (typeof assetId !== "string") throw new Error(`report ${i}: assetId must be a string`);
    if (typeof signature !== "string" || !/^[0-9a-fA-F]{128}$/.test(signature)) {
      throw new Error(`report ${i}: signature must be 64 bytes of hex`);
    }
    return {
      assetId,
      nav: integer(r.nav, `report ${i}: nav`),
      timestamp: integer(r.timestamp, `report ${i}: timestamp`),
      signature: Buffer.from(signature, "hex"),
    };
  });
}

function integer(value: unknown, label: string): bigint {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`${label} must be a non-negative integer (use a string for large values)`);
}

export interface RelayerOptions {
  oracle: NavOracle;
  /** Issuer ed25519 public key as a G... strkey. */
  issuer: string;
  /**
   * Current time in Unix seconds, used for the "from the future" check. Defaults
   * to the local clock; pass `() => chain.networkTime()` to use the ledger clock
   * the contract checks against.
   */
  now?: () => bigint | Promise<bigint>;
}

/** Matches `MAX_FUTURE_SKEW` in the contract. */
const MAX_FUTURE_SKEW = 60n;

export class Relayer {
  private readonly now: () => bigint | Promise<bigint>;

  constructor(private readonly options: RelayerOptions) {
    this.now = options.now ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  }

  async relay(reports: NavReport[]): Promise<RelayResult[]> {
    const results: RelayResult[] = [];
    const ordered = [...reports].sort((a, b) => Number(a.timestamp - b.timestamp));
    for (const report of ordered) results.push(await this.relayOne(report));
    return results;
  }

  private async relayOne(report: NavReport): Promise<RelayResult> {
    const { oracle, issuer } = this.options;
    const fields = { oracleId: oracle.contractId, ...report };
    if (!verifyNav(issuer, fields, report.signature)) return { report, status: "bad-signature" };
    if (report.timestamp > (await this.now()) + MAX_FUTURE_SKEW) {
      return { report, status: "from-future" };
    }
    try {
      const last = await oracle.latestRecord(report.assetId);
      if (last) {
        if (report.timestamp <= last.timestamp) return { report, status: "not-newer" };
        const diff = report.nav > last.price ? report.nav - last.price : last.price - report.nav;
        if (diff * 10_000n > last.price * BigInt(await oracle.maxChangeBps())) {
          return {
            report,
            status: "exceeds-max-change",
            detail: "circuit breaker would trip; an admin must review and use force_nav",
          };
        }
      }
      const sent = await oracle.pushNav(
        report.assetId,
        report.nav,
        report.timestamp,
        report.signature,
      );
      return { report, status: "pushed", detail: sent.hash };
    } catch (error) {
      return { report, status: "failed", detail: (error as Error).message };
    }
  }
}
