/**
 * Discover active Blend pool borrowers from Soroban RPC `getEvents` logs,
 * with resumable pagination cursor and optional static seed list.
 */
import { scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";

export interface PoolEventRecord {
  id?: string;
  ledger?: number;
  topic: Array<string | xdr.ScVal>;
  value?: unknown;
}

export interface GetEventsPage {
  events: PoolEventRecord[];
  cursor?: string;
  latestLedger?: number;
}

export interface GetEventsRequest {
  startLedger?: number;
  cursor?: string;
  limit?: number;
  filters: Array<{
    type: "contract";
    contractIds: string[];
  }>;
}

export interface EventSource {
  getEvents(request: GetEventsRequest): Promise<GetEventsPage>;
}

export interface BorrowerDiscoveryOptions {
  /** Blend pool contract ID (`C...`). */
  poolId: string;
  /** Soroban RPC server or mock implementing `getEvents`. */
  eventSource: EventSource;
  /** Optional static seed list merged with discovered borrowers (for RPC retention limits). */
  seedBorrowers?: string[];
  /** Ledger to begin scanning from when no `cursor` is provided. */
  startLedger?: number;
  /** Optional saved cursor from a previous run. */
  cursor?: string;
  /** Maximum events per page (default 100). */
  pageLimit?: number;
  /** Maximum pages per `sync()` call to bound latency (default 20). */
  maxPagesPerSync?: number;
}

export interface BorrowerDiscoveryState {
  cursor?: string;
  lastLedger?: number;
  borrowers: string[];
}

function decodeTopicItem(item: string | xdr.ScVal): string | null {
  if (typeof item === "string") return item;
  try {
    const native = scValToNative(item) as unknown;
    return typeof native === "string" ? native : null;
  } catch {
    return null;
  }
}

function isStellarAddress(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
}

/**
 * Extracts the borrower address from a Blend `borrow` event if present.
 * Blend v2 emits `["borrow", asset_id, user]` (or `["borrow", user, ...]`).
 */
export function extractBorrowerFromEvent(event: PoolEventRecord): string | null {
  const decoded = event.topic.map(decodeTopicItem).filter((v): v is string => v !== null);
  if (decoded.length < 2) return null;
  const kind = decoded[0]?.toLowerCase();
  if (kind !== "borrow") return null;

  // Prefer the last topic element that is a valid G... account (user), falling back to C...
  const candidates = decoded.slice(1).filter(isStellarAddress);
  const account = candidates.find((c) => StrKey.isValidEd25519PublicKey(c));
  if (account) return account;
  if (candidates.length >= 2) return candidates[1] ?? null;
  return candidates[0] ?? null;
}

export class BorrowerDiscovery {
  private readonly borrowers: Set<string>;
  private cursor?: string;
  private lastLedger?: number;

  constructor(private readonly options: BorrowerDiscoveryOptions) {
    this.borrowers = new Set((options.seedBorrowers ?? []).map((b) => b.trim()).filter(Boolean));
    this.cursor = options.cursor;
    this.lastLedger = options.startLedger;
  }

  /** Pulls new Blend `borrow` events from the current cursor/startLedger and updates the watch list. */
  async sync(): Promise<string[]> {
    const limit = this.options.pageLimit ?? 100;
    const maxPages = this.options.maxPagesPerSync ?? 20;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const req: GetEventsRequest = {
        limit,
        filters: [{ type: "contract", contractIds: [this.options.poolId] }],
      };
      if (this.cursor) {
        req.cursor = this.cursor;
      } else if (this.lastLedger !== undefined) {
        req.startLedger = this.lastLedger;
      }

      const page = await this.options.eventSource.getEvents(req);
      for (const ev of page.events) {
        const borrower = extractBorrowerFromEvent(ev);
        if (borrower) this.borrowers.add(borrower);
        if (ev.ledger !== undefined) {
          this.lastLedger =
            this.lastLedger === undefined ? ev.ledger : Math.max(this.lastLedger, ev.ledger);
        }
      }

      const prevCursor = this.cursor;
      if (page.cursor) {
        this.cursor = page.cursor;
      } else if (page.events.length > 0) {
        const lastId = page.events[page.events.length - 1]?.id;
        if (lastId) this.cursor = lastId;
      }

      if (page.latestLedger !== undefined && this.lastLedger === undefined) {
        this.lastLedger = page.latestLedger;
      }

      if (page.events.length < limit || (this.cursor && this.cursor === prevCursor)) {
        break;
      }
    }

    return [...this.borrowers].sort();
  }

  /** Returns a `users` callback compatible with `KeeperOptions.users`. */
  asUsersCallback(): () => Promise<string[]> {
    return () => this.sync();
  }

  /** Snapshot of cursor, ledger, and known borrowers for persistence across restarts. */
  state(): BorrowerDiscoveryState {
    return {
      cursor: this.cursor,
      lastLedger: this.lastLedger,
      borrowers: [...this.borrowers].sort(),
    };
  }
}
