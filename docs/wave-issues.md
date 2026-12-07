# Starter Wave backlog

Complexity: Trivial 100, Medium 150, High 200 points. Each task is open work, not yet implemented.

Full check for every task: `npm run format:check && npm run lint && npm run typecheck && npm test && npm run build`

## 1. Borrower discovery from pool events (Medium, 150)

**Context:** The keeper needs a hand-written borrower list.
**Files:** new `src/discovery.ts`, `src/index.ts`, `examples/run-keeper.ts`.
**Scope:** Build the watch list from Blend borrow events with `getEvents`, with a resumable cursor, as the `users`
callback of `Keeper`. RPC event retention is limited, so allow a seed list.
**Done when:** unit tests run on recorded event fixtures.
**Test:** `npm test`

## 2. Partial fills sized to working capital (Medium, 150)

**Context:** The keeper always fills 100% of an auction, so the liquidator must hold the whole debt.
**Files:** `src/keeper.ts`, `src/health.ts`, `test/keeper.test.ts`.
**Scope:** Choose the percentage from the liquidator's balance, the auction's dToken bid and the reserve `d_rate`.
**Done when:** tests for enough, partial and no capital.
**Test:** `npm test`

## 3. Deployment helpers in the library (Medium, 150)

**Context:** `examples/testnet-pool-setup.ts` holds the deploy and Blend set-up code, so others cannot reuse it, and
a failed run starts again from nothing.
**Files:** new `src/deploy.ts`, `examples/testnet-pool-setup.ts`.
**Scope:** Move deploy, contract-id, pool and backstop steps into `src/`, and let a run resume from the deployment file.
**Done when:** encoding and contract-id derivation are unit tested and the example still completes on testnet.
**Test:** `npm test`, then `DRY_RUN=0 npm run example:setup`

## 4. Scheduled testnet end-to-end workflow (Medium, 150)

**Context:** CI uses fakes for the network. A protocol or testnet change would go unnoticed.
**Files:** new `.github/workflows/testnet.yml`.
**Scope:** A manually triggered and weekly workflow that builds `ballast-contracts` at a pinned commit and runs the
set-up example; upload the deployment file as an artifact. No repository secrets are needed.
**Done when:** one green run is linked in the pull request.
**Test:** `npm run example:setup` (dry run) locally, the workflow on a fork

## 5. NAV feed adapter over HTTP (Medium, 150)

**Context:** The relayer reads reports from a file.
**Files:** `src/relayer.ts`, new `examples/relay-http.ts`.
**Scope:** Poll an issuer URL returning the documented JSON, with timeout, size limit and back-off. Signature checks
stay mandatory.
**Done when:** tests cover success, timeout, oversized and malformed responses without network access.
**Test:** `npm test`

## 6. Keeper counters (Trivial, 100)

**Context:** Operators want counts and the time of the last success, not only log lines.
**Files:** new `src/stats.ts`, `src/index.ts`.
**Scope:** A helper usable as `onAction` that counts `KeeperAction` types. No new runtime dependency.
**Done when:** unit tests.
**Test:** `npm test`

## 7. Health table for many borrowers (Trivial, 100)

**Context:** `read-health.ts` shows one position.
**Files:** new `examples/health-table.ts`, `README.md`.
**Scope:** Read `BORROWERS`, print them sorted by health, mark those below 1.1; one failure must not stop the table.
**Done when:** it type-checks and the README lists it.
**Test:** `npm run typecheck`
