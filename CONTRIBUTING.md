# Contributing

1. Pick an issue (see `docs/wave-issues.md`) and comment on it before starting.
2. Keep pull requests focused; use Conventional Commit messages.
3. Before opening a PR run:

   ```sh
   npm run format:check && npm run lint && npm run typecheck && npm test && npm run build
   ```

4. Add tests that run without a network. Live testnet checks must be opt-in.
5. Never commit keys or `.env` files.
6. Open the PR with `Closes #<issue>`.
