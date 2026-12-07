/** Client for the `nav-oracle` contract and the signed NAV message format. */
import { Keypair, xdr } from "@stellar/stellar-sdk";
import type { Chain, InvokeResult } from "./chain.js";
import { address, bytes, i128, stellarAsset, sym, u64, vec } from "./scval.js";

/** Domain separator; must match `DOMAIN` in the contract. */
export const NAV_DOMAIN = "bst_nav1";

export interface NavFields {
  /** nav-oracle contract id (C...). Binds the signature to one oracle. */
  oracleId: string;
  /** Fund token contract id (C...). */
  assetId: string;
  /** NAV per share, scaled by the oracle decimals. */
  nav: bigint;
  /** Unix seconds the NAV was struck. */
  timestamp: bigint;
}

/** Byte-identical to the contract's `nav_message`. */
export function buildNavMessage(fields: NavFields): Buffer {
  const value: xdr.ScVal = vec([
    sym(NAV_DOMAIN),
    address(fields.oracleId),
    stellarAsset(fields.assetId),
    i128(fields.nav),
    u64(fields.timestamp),
  ]);
  return Buffer.from(value.toXDR());
}

/** Issuer side: sign a NAV report with the issuer ed25519 key. */
export function signNav(signer: Keypair, fields: NavFields): Buffer {
  return Buffer.from(signer.sign(buildNavMessage(fields)));
}

export function verifyNav(issuer: string, fields: NavFields, signature: Uint8Array): boolean {
  if (signature.length !== 64) return false;
  return Keypair.fromPublicKey(issuer).verify(buildNavMessage(fields), Buffer.from(signature));
}

export interface PriceData {
  price: bigint;
  timestamp: bigint;
}

export class NavOracle {
  constructor(
    private readonly chain: Chain,
    readonly contractId: string,
  ) {}

  async decimals(): Promise<number> {
    return Number(await this.chain.read(this.contractId, "decimals"));
  }

  /** Latest usable price, or `null` when stale, paused or unknown. */
  async lastPrice(assetId: string): Promise<PriceData | null> {
    const out = await this.chain.read(this.contractId, "lastprice", [stellarAsset(assetId)]);
    return (out as PriceData | null | undefined) ?? null;
  }

  /** Newest stored record, ignoring staleness haircuts. */
  async latestRecord(assetId: string): Promise<PriceData | null> {
    const out = await this.chain.read(this.contractId, "prices", [
      stellarAsset(assetId),
      xdr.ScVal.scvU32(1),
    ]);
    return (out as PriceData[] | null | undefined)?.[0] ?? null;
  }

  async maxChangeBps(): Promise<number> {
    const config = (await this.chain.read(this.contractId, "config")) as {
      max_change_bps: number;
    };
    return Number(config.max_change_bps);
  }

  pushNav(
    assetId: string,
    nav: bigint,
    timestamp: bigint,
    signature: Uint8Array,
  ): Promise<InvokeResult> {
    return this.chain.invoke(this.contractId, "push_nav", [
      stellarAsset(assetId),
      i128(nav),
      u64(timestamp),
      bytes(signature),
    ]);
  }
}
