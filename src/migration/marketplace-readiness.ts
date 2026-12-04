// What a migrated artwork needs to show up and trade on Solana's marketplaces (Magic Eden, Tensor) and wallets
// (Phantom, Solflare, Backpack), checked against the asset itself. See docs/PROTOCOL-PLAN.md §18.
//
// The facts behind each rule:
// - Magic Eden lists a Metaplex Core collection only by its on-chain collection address, so a successor must be a
//   member of a Core collection (help.magiceden.io, "How do I list my collection").
// - Marketplaces and wallets read the name and image from the metadata JSON at the URI, in the Metaplex token
//   standard: name, description, image, attributes [{trait_type, value}], properties.files [{uri, type}],
//   properties.category (metaplex.com/docs/smart-contracts/token-metadata/token-standard).
// - Core marketplaces list without escrow: the seller adds an owner-managed Freeze Delegate (frozen) and Transfer
//   Delegate with the marketplace as authority. On a sale or transfer their authority returns to the new owner, but
//   the plugins stay on the asset (proven in protocol/gateway/test-bed/marketplace.gateway.test.ts).
import type { AssetV1, CollectionV1, PluginAuthority } from "@metaplex-foundation/mpl-core";

export interface Problem {
  /** `error`: a marketplace would not show or group it correctly. `warn`: it works, but something is worse. */
  level: "error" | "warn";
  message: string;
}

/**
 * Hosts whose content cannot be changed or taken down by one company: Arweave and IPFS. Not gateway.irys.xyz: since
 * Irys retired its Arweave uploads (1 November 2026) it serves Irys's own chain too, so its URL no longer says the file
 * is on Arweave. A file Irys stored on Arweave before then is at https://arweave.net/<the same ID>.
 *
 * Nor an Arweave name (ArNS): `https://<name>.arweave.net/` and `ar://<name>` go wherever the name's holder points them
 * (Grok review, G4). A file's own address is a 43-character ID. Its own subdomain is that ID in base32, 52 characters;
 * a name has at most 51.
 */
const PERMANENT_HOSTS = [/^ar:\/\/[\w-]{43}(\/|$)/, /^ipfs:\/\//, /^https:\/\/arweave\.net\//, /^https:\/\/[a-z2-7]{52}\.arweave\.net\//];
export const isPermanentUri = (uri: string) => PERMANENT_HOSTS.some((host) => host.test(uri));

/**
 * Which URIs count as stored. Permanent storage by default; on the local validator only, the caller may also accept
 * this machine's test store (src/nft/storage.ts), which stands in for Arweave there the way anvil stands in for Ethereum.
 */
export interface StorageRule {
  stored?: (uri: string) => boolean;
}

export interface MetadataFile {
  uri: string;
  type: string;
}

export interface MetaplexMetadataJson {
  name: string;
  description?: string;
  image: string;
  animation_url?: string;
  external_url?: string;
  attributes: { trait_type: string; value: string }[];
  properties: { files: MetadataFile[]; category: string };
}

export interface SuccessorJsonInput {
  /** The source token's own metadata, as its contract serves it (OpenSea's format: name, description, image, attributes). */
  source: { name?: string; description?: string; external_url?: string; attributes?: { trait_type?: string; value?: unknown }[] };
  /** The media after it is stored permanently (Arweave), and its MIME type. */
  image: MetadataFile;
  animation?: MetadataFile;
  /** What is known when the metadata is approved: the source token, written as traits so marketplaces show them. */
  provenance: { chainId: bigint; contract: string; tokenId: bigint };
}

const CHAINS: Record<string, string> = { "1": "Ethereum", "11155111": "Sepolia", "31337": "Local" };

/**
 * The successor's metadata JSON in the Metaplex standard, from the source token's metadata. The source's traits
 * come first and keep their names. Provenance traits follow, so a buyer sees on the marketplace where the piece
 * came from. The on-chain Attributes plugin (GATEWAY-SPEC §5) stays the authoritative record.
 */
export function successorMetadataJson(input: SuccessorJsonInput, options: { requirePermanent?: boolean } = {}): MetaplexMetadataJson {
  const { source, image, animation, provenance } = input;
  const name = source.name?.trim();
  if (!name) throw new Error("The source metadata has no name.");
  // Some sources list a trait twice (OpenSea's Storefront does); a marketplace would show it twice.
  const seen = new Set<string>();
  const traits = (source.attributes ?? [])
    .filter((a) => a.trait_type && a.value !== undefined && a.value !== null)
    .map((a) => ({ trait_type: String(a.trait_type).trim(), value: String(a.value).trim() }))
    .filter((a) => {
      const key = `${a.trait_type}\u0000${a.value}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const json: MetaplexMetadataJson = {
    name,
    ...(source.description ? { description: source.description } : {}),
    image: image.uri,
    ...(animation ? { animation_url: animation.uri } : {}),
    ...(source.external_url ? { external_url: source.external_url } : {}),
    attributes: [
      ...traits,
      { trait_type: "Migrated from", value: CHAINS[provenance.chainId.toString()] ?? `Chain ${provenance.chainId}` },
      { trait_type: "Source contract", value: provenance.contract },
      { trait_type: "Source token ID", value: provenance.tokenId.toString() },
    ],
    properties: { files: [image, ...(animation ? [animation] : [])], category: categoryOf(animation ?? image) },
  };
  // A local rehearsal stores files on this machine; everything published must be on permanent storage.
  const permanence = /not stored permanently/;
  const problems = metadataJsonProblems(json).filter((p) => p.level === "error" && (options.requirePermanent !== false || !permanence.test(p.message)));
  if (problems.length > 0) throw new Error(problems.map((p) => p.message).join(" "));
  return json;
}

function categoryOf(file: MetadataFile): string {
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("audio/")) return "audio";
  if (file.type.startsWith("model/")) return "vr";
  if (file.type === "text/html") return "html";
  return "image";
}

/** The metadata JSON against the Metaplex standard, as marketplaces and wallets read it. */
export function metadataJsonProblems(json: unknown, { stored = isPermanentUri }: StorageRule = {}): Problem[] {
  const problems: Problem[] = [];
  const error = (message: string) => problems.push({ level: "error", message });
  const warn = (message: string) => problems.push({ level: "warn", message });
  if (typeof json !== "object" || json === null) return [{ level: "error", message: "The metadata is not a JSON object." }];
  const j = json as Record<string, unknown>;
  if (typeof j.name !== "string" || j.name.length === 0) error("The metadata has no name.");
  if (typeof j.image !== "string" || j.image.length === 0) error("The metadata has no image, so marketplaces show a blank tile.");
  else if (!stored(j.image)) error(`The image is not stored permanently (${j.image}). Store it on Arweave first.`);
  if (typeof j.animation_url === "string" && !stored(j.animation_url)) error(`The animation is not stored permanently (${j.animation_url}).`);
  if (j.description === undefined) warn("The metadata has no description.");
  if (j.attributes !== undefined) {
    const ok = Array.isArray(j.attributes) && j.attributes.every((a) => typeof a === "object" && a !== null && typeof (a as Record<string, unknown>).trait_type === "string" && typeof (a as Record<string, unknown>).value === "string");
    if (!ok) error("The attributes must be a list of {trait_type, value} strings, or marketplaces will not show the traits.");
  }
  const props = j.properties as Record<string, unknown> | undefined;
  const files = props?.files;
  if (!Array.isArray(files) || files.length === 0) error("properties.files is missing, so some wallets do not know the media type.");
  else {
    for (const f of files as Record<string, unknown>[]) {
      if (typeof f?.uri !== "string" || typeof f?.type !== "string") error("Each file in properties.files needs a uri and a type.");
      // The image and animation are named once, above, when they are listed here too.
      else if (!stored(f.uri) && f.uri !== j.image && f.uri !== j.animation_url) error(`A file is not stored permanently (${f.uri}).`);
    }
    if (typeof j.image === "string" && !(files as Record<string, unknown>[]).some((f) => f?.uri === j.image)) warn("The image is not listed in properties.files.");
  }
  if (typeof props?.category !== "string") error("properties.category is missing (for example image or video).");
  return problems;
}

/** The collection's own metadata JSON: the name and image a marketplace shows on the collection page. */
export function collectionJsonProblems(json: unknown, { stored = isPermanentUri }: StorageRule = {}): Problem[] {
  if (typeof json !== "object" || json === null) return [{ level: "error", message: "The collection metadata is not a JSON object." }];
  const j = json as Record<string, unknown>;
  const problems: Problem[] = [];
  if (typeof j.name !== "string" || j.name.length === 0) problems.push({ level: "error", message: "The collection metadata has no name." });
  if (typeof j.image !== "string" || j.image.length === 0) problems.push({ level: "error", message: "The collection metadata has no image, so its marketplace page has no picture." });
  else if (!stored(j.image)) problems.push({ level: "error", message: `The collection image is not stored permanently (${j.image}).` });
  if (j.description === undefined) problems.push({ level: "warn", message: "The collection metadata has no description." });
  return problems;
}

export interface ReadinessInput {
  asset: AssetV1;
  collection?: CollectionV1;
  assetJson: unknown;
  collectionJson?: unknown;
}

/** Everything that decides whether the asset shows up, is grouped under its collection, and can be listed and sold. */
export function marketplaceProblems({ asset, collection, assetJson, collectionJson }: ReadinessInput, rule: StorageRule = {}): Problem[] {
  const stored = rule.stored ?? isPermanentUri;
  const problems: Problem[] = [];
  const error = (message: string) => problems.push({ level: "error", message });
  const warn = (message: string) => problems.push({ level: "warn", message });

  if (asset.updateAuthority.type !== "Collection") {
    error("The asset is not in a Core collection. Magic Eden lists Core assets only by their collection's address, so it would show as a stray item.");
  } else if (!collection || collection.publicKey !== asset.updateAuthority.address) {
    error("The asset's collection account was not supplied, or it is a different collection.");
  }

  if (!stored(asset.uri)) error(`The asset's URI is not permanent storage (${asset.uri}).`);
  problems.push(...metadataJsonProblems(assetJson, rule));
  if (typeof assetJson === "object" && assetJson !== null && (assetJson as { name?: unknown }).name !== asset.name) {
    warn(`The on-chain name "${asset.name}" differs from the JSON's name. Marketplaces show one or the other.`);
  }

  if (collection) {
    if (collection.name.length === 0) error("The collection has no on-chain name.");
    if (!stored(collection.uri)) error(`The collection's URI is not permanent storage (${collection.uri}).`);
    if (collectionJson === undefined) error("The collection's metadata JSON was not supplied.");
    else problems.push(...collectionJsonProblems(collectionJson, rule));
  }

  const royalties = asset.royalties ?? collection?.royalties;
  if (!royalties) warn("No Royalties plugin on the asset or its collection: marketplaces pay the creator nothing on resales.");
  else {
    if (royalties.basisPoints > 10_000) error(`Royalties of ${royalties.basisPoints} basis points exceed 100%.`);
    const shares = royalties.creators.reduce((sum, c) => sum + c.percentage, 0);
    if (shares !== 100) error(`The royalty creators' shares add up to ${shares}%, not 100%.`);
    // The client returns either form of a rule set: unwrapped ({ type }) or as encoded ({ __kind }).
    const rule = "type" in royalties.ruleSet ? royalties.ruleSet.type : royalties.ruleSet.__kind;
    if (rule !== "None") warn(`The royalties carry a ${rule}, which can stop marketplace programs not on it from moving the asset.`);
  }

  if (asset.freezeDelegate?.frozen || asset.permanentFreezeDelegate?.frozen || collection?.permanentFreezeDelegate?.frozen) {
    warn("The asset is frozen. If it is listed, that is the listing; otherwise it cannot be sold until it is thawed.");
  }
  return problems;
}

const heldByOwner = (a: PluginAuthority) => a.type === "Owner";

export type IntakePreparation =
  | { ready: true; remove: ("FreezeDelegate" | "TransferDelegate" | "BurnDelegate")[] }
  | { ready: false; reason: string };

/**
 * Before a successor can go into a Bin (BINS-MIGRATED-ARTWORK-PROFILE §3, which refuses owner-managed delegates):
 * what a marketplace listing or sale left on it. An expired delegate whose authority is back with the owner is
 * removed by the owner in the retire transaction; a live listing (a delegate held by someone else, or a freeze)
 * must be cancelled on the marketplace first.
 */
export function prepareForBinIntake(asset: AssetV1): IntakePreparation {
  const remove: ("FreezeDelegate" | "TransferDelegate" | "BurnDelegate")[] = [];
  const owned = [
    ["FreezeDelegate", asset.freezeDelegate],
    ["TransferDelegate", asset.transferDelegate],
    ["BurnDelegate", asset.burnDelegate],
  ] as const;
  if (asset.freezeDelegate?.frozen) return { ready: false, reason: "It is frozen, most likely by a marketplace listing. Cancel the listing first." };
  for (const [type, plugin] of owned) {
    if (!plugin) continue;
    if (!heldByOwner(plugin.authority)) return { ready: false, reason: `A ${type} is held by ${plugin.authority.address ?? plugin.authority.type}, most likely a marketplace listing. Cancel the listing first.` };
    remove.push(type);
  }
  return { ready: true, remove };
}
