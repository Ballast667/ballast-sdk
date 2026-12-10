/** Poll an issuer HTTP NAV feed and relay verified reports to the oracle. */
import { Keypair } from "@stellar/stellar-sdk";
import { NavOracle, pollHttpFeed, Relayer, RpcChain } from "../src/index.js";
import { network, required } from "./env.js";

const feedUrl = required("NAV_FEED_URL");
const intervalMs = Number(process.env.INTERVAL_MS ?? "30000");
const timeoutMs = Number(process.env.FEED_TIMEOUT_MS ?? "10000");
const maxBytes = Number(process.env.FEED_MAX_BYTES ?? String(256 * 1024));

const signer = Keypair.fromSecret(required("RELAYER_SECRET"));
const chain = new RpcChain({ ...network(), signer });
const relayer = new Relayer({
  oracle: new NavOracle(chain, required("NAV_ORACLE_ID")),
  issuer: required("ISSUER_PUBLIC_KEY"),
  now: () => chain.networkTime(),
});

const ac = new AbortController();
process.on("SIGINT", () => ac.abort());
process.on("SIGTERM", () => ac.abort());

await pollHttpFeed(relayer, {
  url: feedUrl,
  intervalMs,
  timeoutMs,
  maxBytes,
  signal: ac.signal,
  onResults: (results) => {
    for (const r of results) {
      console.log(`${r.report.timestamp} ${r.status} ${r.detail ?? ""}`);
    }
  },
  onError: (err, nextDelayMs) => {
    console.error(`feed poll failed (${err.message}); retrying in ${nextDelayMs}ms`);
  },
});
