/** Small ScVal builders for the Soroban argument shapes Ballast uses. */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

export const sym = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
export const address = (id: string): xdr.ScVal => new Address(id).toScVal();
export const u32 = (n: number): xdr.ScVal => xdr.ScVal.scvU32(n);
export const u64 = (n: bigint | number): xdr.ScVal => nativeToScVal(BigInt(n), { type: "u64" });
export const i128 = (n: bigint | number): xdr.ScVal => nativeToScVal(BigInt(n), { type: "i128" });
export const bool = (b: boolean): xdr.ScVal => xdr.ScVal.scvBool(b);
export const str = (s: string): xdr.ScVal => nativeToScVal(s, { type: "string" });
export const bytes = (b: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(b));
export const vec = (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);

/** A `#[contracttype]` struct: an ScMap whose symbol keys must be sorted. */
export function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  const entries = Object.keys(fields)
    .sort()
    .map((key) => new xdr.ScMapEntry({ key: sym(key), val: fields[key]! }));
  return xdr.ScVal.scvMap(entries);
}

/** SEP-40 `Asset::Stellar(address)`. */
export const stellarAsset = (id: string): xdr.ScVal => vec([sym("Stellar"), address(id)]);

/** SEP-40 `Asset::Other(symbol)`, for example the `USD` base. */
export const otherAsset = (code: string): xdr.ScVal => vec([sym("Other"), sym(code)]);
