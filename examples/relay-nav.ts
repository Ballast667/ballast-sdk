/** Verify and push the issuer-signed reports in the JSON file given as argument. */
import { readFile } from "node:fs/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { NavOracle, parseFeed, Relayer, RpcChain } from "../src/index.js";
import { network, required } from "./env.js";

const file = process.argv[2];
if (!file) throw new Error("usage: npm run example:relay -- <feed.json>");

const signer = Keypair.fromSecret(required("RELAYER_SECRET"));
const chain = new RpcChain({ ...network(), signer });
const relayer = new Relayer({
  oracle: new NavOracle(chain, required("NAV_ORACLE_ID")),
  issuer: required("ISSUER_PUBLIC_KEY"),
  now: () => chain.networkTime(),
});
for (const result of await relayer.relay(parseFeed(await readFile(file, "utf8")))) {
  console.log(`${result.report.timestamp} ${result.status} ${result.detail ?? ""}`);
}
