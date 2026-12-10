import { Keypair, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  BorrowerDiscovery,
  extractBorrowerFromEvent,
  type EventSource,
  type GetEventsPage,
  type GetEventsRequest,
} from "../src/discovery.js";
import { Keeper } from "../src/keeper.js";
import { address } from "../src/scval.js";

const POOL_ID = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const ASSET_ID = "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ";

const ALICE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const BOB = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const CAROL = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();

describe("BorrowerDiscovery", () => {
  it("extracts borrowers from both ScVal and decoded string topics and ignores non-borrow events", () => {
    const scValEvent = {
      id: "0001-1",
      ledger: 100,
      topic: [xdr.ScVal.scvSymbol("borrow"), address(ASSET_ID), address(ALICE)],
    };
    expect(extractBorrowerFromEvent(scValEvent)).toBe(ALICE);

    const supplyEvent = {
      id: "0001-2",
      ledger: 101,
      topic: [xdr.ScVal.scvSymbol("supply"), address(ASSET_ID), address(BOB)],
    };
    expect(extractBorrowerFromEvent(supplyEvent)).toBeNull();
  });

  it("merges seed borrowers with paginated borrow events and resumes cleanly from saved cursor", async () => {
    const seenRequests: GetEventsRequest[] = [];
    const pages: GetEventsPage[] = [
      {
        events: [
          { id: "ev-1", ledger: 500, topic: ["borrow", ASSET_ID, ALICE] },
          { id: "ev-2", ledger: 501, topic: ["repay", ASSET_ID, CAROL] },
        ],
        cursor: "cur-1",
        latestLedger: 505,
      },
      {
        events: [{ id: "ev-3", ledger: 502, topic: ["borrow", ASSET_ID, BOB] }],
        cursor: "cur-2",
        latestLedger: 505,
      },
      {
        events: [],
        cursor: "cur-2",
        latestLedger: 506,
      },
    ];

    let call = 0;
    const eventSource: EventSource = {
      async getEvents(req) {
        seenRequests.push(req);
        return pages[call++] ?? { events: [], cursor: req.cursor };
      },
    };

    const discovery = new BorrowerDiscovery({
      poolId: POOL_ID,
      eventSource,
      seedBorrowers: [CAROL, ALICE],
      startLedger: 490,
      pageLimit: 2,
    });

    const first = await discovery.sync();
    expect(first).toEqual([ALICE, BOB, CAROL].sort());
    expect(seenRequests[0]?.startLedger).toBe(490);
    expect(seenRequests[1]?.cursor).toBe("cur-1");

    const snapshot = discovery.state();
    expect(snapshot.cursor).toBe("cur-2");
    expect(snapshot.lastLedger).toBe(502);

    // Resumed instance starts from saved cursor without re-scanning startLedger
    const resumed = new BorrowerDiscovery({
      poolId: POOL_ID,
      eventSource,
      seedBorrowers: snapshot.borrowers,
      cursor: snapshot.cursor,
      pageLimit: 2,
    });
    const second = await resumed.sync();
    expect(second).toEqual([ALICE, BOB, CAROL].sort());
    expect(seenRequests[2]?.cursor).toBe("cur-2");
    expect(seenRequests[2]?.startLedger).toBeUndefined();
  });

  it("plugs directly into Keeper via asUsersCallback()", async () => {
    const eventSource: EventSource = {
      async getEvents() {
        return {
          events: [{ id: "ev-10", ledger: 600, topic: ["borrow", ASSET_ID, ALICE] }],
          cursor: "cur-10",
        };
      },
    };
    const discovery = new BorrowerDiscovery({
      poolId: POOL_ID,
      eventSource,
      startLedger: 599,
    });

    const keeper = new Keeper({
      pool: {
        health: vi
          .fn()
          .mockResolvedValue({ healthFactor: 1.5, collateralBase: 150n, liabilityBase: 100n }),
        auction: vi.fn().mockResolvedValue(null),
        planLiquidation: vi.fn(),
        createAuction: vi.fn(),
      },
      liquidator: { simulate: vi.fn(), liquidate: vi.fn() },
      latestLedger: async () => 600,
      users: discovery.asUsersCallback(),
      minProfit: 1n,
    });

    const actions = await keeper.tick();
    expect(actions).toEqual([{ user: ALICE, type: "healthy", healthFactor: 1.5 }]);
  });
});
