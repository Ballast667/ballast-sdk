/** Print a sorted health table for multiple borrowers (read only, no key needed). */
import { pathToFileURL } from "node:url";
import { BlendPool, RpcChain, type Health } from "../src/index.js";
import { network, required } from "./env.js";

export const WARN_HEALTH_THRESHOLD = 1.1;

export interface HealthReader {
  health(borrower: string): Promise<Health>;
}

export interface HealthTableRow {
  borrower: string;
  health?: Health;
  error?: string;
}

export function parseBorrowers(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Fetches health for every borrower independently (one failure does not abort the rest)
 * and sorts rows by ascending health factor, placing errors at the end.
 */
export async function collectHealthTable(
  pool: HealthReader,
  borrowers: string[],
): Promise<HealthTableRow[]> {
  const settled = await Promise.all(
    borrowers.map(async (borrower): Promise<HealthTableRow> => {
      try {
        const health = await pool.health(borrower);
        return { borrower, health };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return { borrower, error: message };
      }
    }),
  );

  return settled.sort((a, b) => {
    if (a.error && b.error) return a.borrower.localeCompare(b.borrower);
    if (a.error) return 1;
    if (b.error) return -1;
    return (a.health?.healthFactor ?? Infinity) - (b.health?.healthFactor ?? Infinity);
  });
}

export function formatHealthTable(
  rows: HealthTableRow[],
  warnThreshold = WARN_HEALTH_THRESHOLD,
): string {
  const header = ["BORROWER", "HEALTH", "COLLATERAL", "LIABILITIES", "STATUS"];
  const body = rows.map((row) => {
    if (row.error || !row.health) {
      return [row.borrower, "ERR", "-", "-", `ERROR: ${row.error ?? "unknown"}`];
    }
    const hf = row.health.healthFactor;
    const hfStr = Number.isFinite(hf) ? hf.toFixed(4) : "inf";
    const status = hf < warnThreshold ? `LOW (<${warnThreshold})` : "OK";
    return [
      row.borrower,
      hfStr,
      row.health.collateralBase.toString(),
      row.health.liabilityBase.toString(),
      status,
    ];
  });

  const allRows = [header, ...body];
  const widths = header.map((_, col) => Math.max(...allRows.map((r) => (r[col] ?? "").length)));
  const render = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ");
  const divider = widths.map((w) => "-".repeat(w)).join("  ");

  return [render(header), divider, ...body.map(render)].join("\n");
}

async function main(): Promise<void> {
  const borrowers = parseBorrowers(required("BORROWERS"));
  if (borrowers.length === 0) {
    throw new Error("BORROWERS must contain at least one comma-separated address");
  }
  const chain = new RpcChain(network());
  const pool = new BlendPool(chain, required("BLEND_POOL_ID"));
  const rows = await collectHealthTable(pool, borrowers);
  console.log(formatHealthTable(rows));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
