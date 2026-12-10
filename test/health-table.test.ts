import { describe, expect, it } from "vitest";
import {
  collectHealthTable,
  formatHealthTable,
  parseBorrowers,
  type HealthReader,
} from "../examples/health-table.js";
import type { Health } from "../src/health.js";

function makeHealth(healthFactor: number, collateralBase = 1000n, liabilityBase = 800n): Health {
  return { healthFactor, collateralBase, liabilityBase };
}

describe("health-table example", () => {
  it("parses comma-separated BORROWERS trimming whitespace", () => {
    expect(parseBorrowers(" GAAA , GBBB,  ,GCCC ")).toEqual(["GAAA", "GBBB", "GCCC"]);
  });

  it("sorts borrowers ascending by health factor and continues on individual failures", async () => {
    const reader: HealthReader = {
      async health(borrower: string): Promise<Health> {
        if (borrower === "GFAIL") throw new Error("rpc timeout");
        if (borrower === "GHIGH") return makeHealth(1.45, 1450n, 1000n);
        if (borrower === "GLOW") return makeHealth(1.04, 1040n, 1000n);
        return makeHealth(0.95, 950n, 1000n);
      },
    };

    const rows = await collectHealthTable(reader, ["GHIGH", "GFAIL", "GLOW", "GCRIT"]);
    expect(rows.map((r) => r.borrower)).toEqual(["GCRIT", "GLOW", "GHIGH", "GFAIL"]);
    expect(rows[3]?.error).toContain("rpc timeout");

    const table = formatHealthTable(rows);
    expect(table).toContain("GCRIT");
    expect(table).toContain("LOW (<1.1)");
    expect(table).toContain("OK");
    expect(table).toContain("ERROR: rpc timeout");
  });
});
