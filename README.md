# ballast-sdk

**Documentation:** <https://joseph-6.gitbook.io/ballast-documentation/>

TypeScript SDK for [ballast-contracts](https://github.com/Ballast667/ballast-contracts): relay issuer-signed NAV,
read Blend v2 position health and run a keeper that liquidates fund-token collateral through redemption.

> **Not audited. Testnet and local networks only.** The SDK refuses to sign for the public network.

## Why it matters for Stellar

Using tokenized funds as collateral on Stellar needs off-chain operators: someone to publish NAV to a SEP-40 oracle
and someone to liquidate unhealthy Blend positions. This package is both, as a library you run yourself.

## Install

Node 22.12 or later. The package is not published to npm yet.

```sh
git clone https://github.com/Ballast667/ballast-sdk
cd ballast-sdk
npm ci
```

## 5-minute quick start

```sh
npm test            # no network needed
npm run build
```

With a deployed pool, read a position (no key needed):

```sh
STELLAR_RPC_URL=... BLEND_POOL_ID=C... BORROWER=G... npm run example:health
```

## API reference

| Export | Purpose |
|---|---|
| `RpcChain` | Soroban RPC adapter implementing `Chain` (`read`, `invoke`, `latestLedger`), plus `networkTime` (latest ledger close time) |
| `NavOracle` | `lastPrice`, `latestRecord`, `pushNav`, `maxChangeBps`, `decimals` |
| `buildNavMessage`, `signNav`, `verifyNav` | The signed NAV format, byte-identical to the contract |
| `Relayer`, `parseFeed` | Verify signature, ordering, clock and breaker bound, then push. Pass `now: () => chain.networkTime()` to check against the ledger clock |
| `BlendPool` | `positions`, `reserves`, `health`, `auction`, `planLiquidation`, `createAuction` |
| `reserveConfigScVal` | Argument for `queue_set_reserve` |
| `computeHealth`, `auctionModifiers` | Pure Blend v2 math |
| `Liquidator` | `simulate`, `liquidate` |
| `Keeper` | `tick()` and `run(intervalMs, signal)` |
| `scval` | Argument builders |

### Keeper behaviour

For each watched borrower: if there is no auction and health is below 1, open one with a percentage the pool
accepts. If there is an auction, simulate `liquidate`; submit only once it returns at least `minProfit`. The
contract enforces the same bound, so a price change between simulation and inclusion cannot cause a loss.

### Feed format for the relayer

```json
[{ "assetId": "C...", "nav": "10012345", "timestamp": "1796000000", "signature": "<128 hex chars>" }]
```

## Configuration

Variables used by the examples (names listed in `.env.example`; the examples do not load `.env` files themselves,
so export them or use `node --env-file`).

| Variable | Used by | Meaning |
|---|---|---|
| `STELLAR_RPC_URL` | all | RPC endpoint (setup defaults to the public testnet one) |
| `STELLAR_NETWORK_PASSPHRASE` | all | Defaults to testnet |
| `BLEND_POOL_ID` | health, keeper | Pool contract |
| `BORROWER` / `BORROWERS` | health / keeper | Address, or comma-separated addresses |
| `KEEPER_SECRET`, `LIQUIDATOR_ID` | keeper | Allow-listed keeper and liquidator |
| `MIN_PROFIT`, `INTERVAL_MS`, `DRY_RUN` | keeper | Defaults `1`, `10000`, dry run unless `0` |
| `RELAYER_SECRET`, `NAV_ORACLE_ID`, `ISSUER_PUBLIC_KEY` | relay | Fee payer, oracle, issuer NAV key |
| `WASM_DIR`, `BLEND_WASM_DIR` | setup | Ballast and Blend WASM; default to a sibling `ballast-contracts` checkout |
| `FRIENDBOT_URL`, `DEPLOYMENT_FILE` | setup | Defaults: public Friendbot, `testnet-deployment.json` |

## Examples

| Script | What it does |
|---|---|
| `npm run example:health` | Read one position's health factor |
| `npm run example:health-table` | Read `BORROWERS` sorted by health factor, marking positions below 1.1 |
| `npm run example:keeper` | Run the keeper (dry run by default) |
| `npm run example:relay -- feed.json` | Push signed NAV reports |
| `npm run example:setup` | Plan (or with `DRY_RUN=0`, run) the whole flow on testnet: deploy, borrow, NAV shock, liquidation |

## Testnet setup

`examples/testnet-pool-setup.ts` creates throwaway Friendbot accounts and a permissioned fund asset, deploys a
private Blend v2 instance, the Ballast contracts and a pool, then borrows, drops the NAV and lets the keeper
liquidate. No existing keys or contract ids are needed; keys stay in memory.

1. Clone `ballast-contracts` next to this repository and run `stellar contract build` there (Stellar CLI 30+).
2. `npm run example:setup` prints the plan.
3. `DRY_RUN=0 npm run example:setup` runs it. Expect about 25 minutes, mostly waiting for the Dutch auction.

## Compatibility and limitations

* `@stellar/stellar-sdk` 17.5.0, Blend v2, contracts 0.1.x.
* Unit tests use fakes. `example:setup` ran end to end on testnet on 2026-12-07 (borrow, NAV shock, auction,
  liquidation through redemption; transaction hashes in [docs/testnet-deployment.json](docs/testnet-deployment.json)),
  which exercises the RPC adapter, relayer, pool helpers and keeper. `example:health` was also run against that
  pool. On 2026-12-08 `example:relay` pushed two signed reports to a testnet oracle and held back a third that
  exceeded the circuit breaker, and `example:keeper` ran in dry-run mode against the 2026-12-07 pool.
* Transactions are valid for `TX_VALID_LEDGERS` (60) ledgers, bounded by ledger number, so the local clock does not
  affect them. The examples take NAV timestamps from the network clock.
* The keeper watches a list you provide; it does not discover borrowers from events.
* It always tries to fill 100% of an auction, so working capital must cover the whole debt.

## Security

Keys come from environment variables; never commit them. See [SECURITY.md](SECURITY.md).

## Contributing and license

[CONTRIBUTING.md](CONTRIBUTING.md), starter backlog in [docs/wave-issues.md](docs/wave-issues.md). [Apache-2.0](LICENSE).

## Maintainers

| Name | GitHub |
| --- | --- |
| Adeniyi Eniola | [Ennyblack](https://github.com/Ennyblack) |

## Contributors

[![Contributors](https://contrib.rocks/image?repo=Ballast667/ballast-sdk)](https://github.com/Ballast667/ballast-sdk/graphs/contributors)
