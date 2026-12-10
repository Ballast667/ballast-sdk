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

export interface HttpFeedOptions {
  /** HTTP(S) URL returning the issuer-signed NAV JSON array. */
  url: string;
  /** Per-request timeout in milliseconds (default 10_000). */
  timeoutMs?: number;
  /** Maximum response body size in bytes (default 262_144 = 256 KiB). */
  maxBytes?: number;
  /** Custom fetch implementation (primarily for offline tests). */
  fetchImpl?: typeof fetch;
  /** Optional extra HTTP headers (e.g. Authorization or Accept). */
  headers?: Record<string, string>;
}

export interface HttpRelayerPollOptions extends HttpFeedOptions {
  /** Base polling interval in milliseconds when healthy (default 30_000). */
  intervalMs?: number;
  /** Initial back-off delay after a fetch/parse failure in milliseconds (default 1_000). */
  initialBackoffMs?: number;
  /** Maximum back-off delay in milliseconds (default 60_000). */
  maxBackoffMs?: number;
  /** Exponential back-off multiplier (default 2). */
  backoffFactor?: number;
  /** Optional AbortSignal to stop polling cleanly. */
  signal?: AbortSignal;
  /** Optional callback invoked after each successful relay batch. */
  onResults?: (results: RelayResult[]) => void;
  /** Optional callback invoked when a poll fails before backing off. */
  onError?: (error: Error, nextDelayMs: number) => void;
  /** Custom sleep implementation (primarily for deterministic tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_HTTP_MAX_BYTES = 256 * 1024;
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_BACKOFF_FACTOR = 2;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`NAV feed response exceeds maxBytes limit (${declared} > ${maxBytes})`);
    }
  }

  if (!response.body) {
    const text = await response.text();
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen > maxBytes) {
      throw new Error(`NAV feed response exceeds maxBytes limit (${byteLen} > ${maxBytes})`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel("response exceeded maxBytes");
          throw new Error(`NAV feed response exceeds maxBytes limit (${total} > ${maxBytes})`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Fetches and parses an issuer NAV feed over HTTP(S) with strict timeout and response
 * size enforcement. Does not bypass signature verification — pass the returned reports
 * to `Relayer.relay()`.
 */
export async function fetchHttpFeed(options: HttpFeedOptions): Promise<NavReport[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_HTTP_MAX_BYTES;
  const fetchFn = options.fetchImpl ?? fetch;

  if (timeoutMs <= 0) throw new Error("timeoutMs must be positive");
  if (maxBytes <= 0) throw new Error("maxBytes must be positive");

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`NAV feed request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );

  let response: Response;
  try {
    response = await fetchFn(options.url, {
      method: "GET",
      headers: { Accept: "application/json", ...options.headers },
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      throw reason instanceof Error
        ? reason
        : new Error(`NAV feed request timed out after ${timeoutMs}ms`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`NAV feed HTTP error: ${response.status} ${response.statusText}`);
  }

  const body = await readBoundedText(response, maxBytes);
  return parseFeed(body);
}

/**
 * Polls an HTTP NAV feed and relays every fetched report through `relayer.relay()`,
 * preserving mandatory signature, freshness, and circuit-breaker checks. Applies
 * exponential back-off on fetch/parse failures and resets back-off on success.
 */
export async function pollHttpFeed(
  relayer: Relayer,
  options: HttpRelayerPollOptions,
): Promise<void> {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const backoffFactor = options.backoffFactor ?? DEFAULT_BACKOFF_FACTOR;
  const sleepFn = options.sleep ?? defaultSleep;

  let consecutiveFailures = 0;

  while (!options.signal?.aborted) {
    try {
      const reports = await fetchHttpFeed(options);
      const results = await relayer.relay(reports);
      consecutiveFailures = 0;
      options.onResults?.(results);
      if (options.signal?.aborted) break;
      await sleepFn(intervalMs, options.signal);
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      const delay = Math.min(
        maxBackoffMs,
        Math.round(initialBackoffMs * Math.pow(backoffFactor, consecutiveFailures)),
      );
      consecutiveFailures += 1;
      options.onError?.(error, delay);
      if (options.signal?.aborted) break;
      await sleepFn(delay, options.signal);
    }
  }
}
