/** Shared configuration loading for the examples. Values come from env vars only. */
import { Networks } from "@stellar/stellar-sdk";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable ${name} (see .env.example)`);
  return value;
}

export const network = () => ({
  rpcUrl: required("STELLAR_RPC_URL"),
  networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET,
});
