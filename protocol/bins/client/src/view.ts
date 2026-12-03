// Read-only descriptions of what a permit names, for a UI: a Core asset, a Token Metadata NFT or
// an SPL token, what it is called, and whether its owner still holds it. Runs in a browser.

import { TokenStandard, getMetadataAccountDataSerializer } from "@metaplex-foundation/mpl-token-metadata";
import { unwrapOption } from "@metaplex-foundation/umi";
import { AccountLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, unpackMint } from "@solana/spl-token";
import { Connection, PublicKey } from "@solana/web3.js";
import { MPL_CORE_PROGRAM_ID, TOKEN_METADATA_PROGRAM_ID, tokenMetadataAddresses } from "./bins.js";

export type SourceInfo =
  /**
   * A Metaplex Core asset; `owner` is who holds it now. `supported` is false for an asset the
   * program refuses to retire (plugins, or a collection), with the reason (spec §4.1).
   */
  | { kind: "core"; name: string; uri: string; owner: PublicKey; supported: boolean; unsupportedReason?: string }
  /** A Token Metadata NFT or pNFT, by its mint. */
  | { kind: "nft"; name: string; uri: string; programmable: boolean }
  /** An SPL token mint. */
  | { kind: "tokens"; decimals: number }
  /** Burned: the Core asset is emptied, or the NFT's mint has no supply and no metadata left. */
  | { kind: "retired" }
  | { kind: "unknown" };

/**
 * Core `AssetV1`: key, owner, update authority (tagged), name, uri, sequence. The program accepts
 * only the bare asset: no bytes after the sequence (a plugin header would follow it) and no
 * collection as update authority (§4.1).
 */
export function parseCoreAsset(data: Buffer): { owner: PublicKey; name: string; uri: string; supported: boolean; unsupportedReason?: string } | null {
  if (data[0] !== 1) return null;
  let offset = 1;
  const owner = new PublicKey(data.subarray(offset, offset + 32));
  offset += 32;
  const updateAuthority = data[offset];
  offset += updateAuthority === 0 ? 1 : 33;
  const text = () => {
    const length = data.readUInt32LE(offset);
    const value = data.subarray(offset + 4, offset + 4 + length).toString("utf8");
    offset += 4 + length;
    return value;
  };
  const name = text();
  const uri = text();
  const baseLength = offset + (data[offset] === 0 ? 1 : 9);
  const unsupportedReason = updateAuthority === 2 ? "it belongs to a collection" : data.length !== baseLength ? "it has plugins" : undefined;
  return { owner, name, uri, supported: unsupportedReason === undefined, unsupportedReason };
}

/**
 * What `source` is. `expect` says which kind of permit names it: an asset permit names a Core
 * asset or an NFT's mint, a token permit a token mint.
 */
export async function describeSource(connection: Connection, source: PublicKey, expect: "asset" | "tokens"): Promise<SourceInfo> {
  const info = await connection.getAccountInfo(source, "confirmed");
  if (!info) return { kind: expect === "asset" ? "retired" : "unknown" };
  if (info.owner.equals(MPL_CORE_PROGRAM_ID)) {
    if (info.data.length <= 1) return { kind: "retired" };
    const asset = parseCoreAsset(info.data);
    return asset ? { kind: "core", ...asset } : { kind: "unknown" };
  }
  if (!info.owner.equals(TOKEN_PROGRAM_ID)) return { kind: "unknown" };
  const mint = unpackMint(source, info);
  if (expect === "tokens") return { kind: "tokens", decimals: mint.decimals };
  const metadata = await connection.getAccountInfo(tokenMetadataAddresses(source, PublicKey.default).metadata, "confirmed");
  // A burned NFT keeps its mint, with no supply; its metadata is closed or reset.
  if (!metadata?.owner.equals(TOKEN_METADATA_PROGRAM_ID) || metadata.data[0] !== 4) return { kind: mint.supply === 0n ? "retired" : "unknown" };
  const [data] = getMetadataAccountDataSerializer().deserialize(metadata.data);
  const trim = (value: string) => value.replace(/\0+$/, "");
  return {
    kind: "nft",
    name: trim(data.name),
    uri: trim(data.uri),
    programmable: unwrapOption(data.tokenStandard) === TokenStandard.ProgrammableNonFungible,
  };
}

/** `owner`'s balance of `mint` in their associated token account, in raw units; 0 without one. */
export async function tokenBalance(connection: Connection, mint: PublicKey, owner: PublicKey): Promise<bigint> {
  const account = await connection.getAccountInfo(getAssociatedTokenAddressSync(mint, owner, true), "confirmed");
  return account?.owner.equals(TOKEN_PROGRAM_ID) ? AccountLayout.decode(account.data).amount : 0n;
}
