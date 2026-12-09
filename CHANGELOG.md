# Changelog

## [Unreleased]

### Added
- RPC adapter, NAV signing and relayer, Blend v2 health math and pool helpers, liquidation keeper.
- Examples: health read, keeper, relayer, and a full testnet flow from deployment to liquidation.
- `RpcChain.networkTime()`: close time of the latest ledger. `Relayer` accepts an asynchronous `now`.
- `scripts/create-issues.sh`: creates the Wave issues in `docs/wave-issues.md`, skipping existing titles.

### Fixed
- Transactions were bounded by the local clock (`setTimeout(300)`) and expired on a machine running more than five
  minutes behind the network. They are now bounded by ledger number.
- The relay and setup examples took NAV timestamps from the local clock, so a clock behind the network made the
  relayer refuse fresh reports as "from the future". They now use the ledger clock.
