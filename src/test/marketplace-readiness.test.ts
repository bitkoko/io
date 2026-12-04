import type { AssetV1, CollectionV1 } from "@metaplex-foundation/mpl-core";
import { publicKey } from "@metaplex-foundation/umi";
import { describe, expect, it } from "vitest";
import {
  collectionJsonProblems,
  isPermanentUri,
  marketplaceProblems,
  metadataJsonProblems,
  prepareForBinIntake,
  successorMetadataJson,
} from "@/migration/marketplace-readiness";

const AR = (name: string) => `ar://${name.padEnd(43, "_")}`;
const COLLECTION = publicKey("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU");
const OTHER = publicKey("6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr");
const CREATOR = publicKey("11111111111111111111111111111111");
const royalties = { basisPoints: 500, creators: [{ address: CREATOR, percentage: 100 }], ruleSet: { type: "None" as const }, authority: { type: "UpdateAuthority" as const }, offset: 0n };

const asset = (overrides: Partial<AssetV1> = {}) =>
  ({ publicKey: OTHER, owner: CREATOR, name: "AZAT #2", uri: "https://arweave.net/json", updateAuthority: { type: "Collection", address: COLLECTION }, ...overrides }) as unknown as AssetV1;
const collection = (overrides: Partial<CollectionV1> = {}) =>
  ({ publicKey: COLLECTION, name: "AZAT", uri: "https://arweave.net/collection", updateAuthority: OTHER, royalties, ...overrides }) as unknown as CollectionV1;

const goodJson = successorMetadataJson({
  source: { name: "AZAT #2", description: "Second of ten.", attributes: [{ trait_type: "Series", value: "AZAT" }, { trait_type: "Number", value: 2 }] },
  image: { uri: "https://arweave.net/image", type: "image/png" },
  provenance: { chainId: 1n, contract: "0x495f947276749Ce646f68AC8c248420045cb7b5e", tokenId: 123n },
});
const collectionJson = { name: "AZAT", description: "Ten works.", image: "https://arweave.net/cover" };
const errors = (problems: { level: string; message: string }[]) => problems.filter((p) => p.level === "error").map((p) => p.message);

describe("the successor's metadata JSON", () => {
  it("keeps the source's traits, as strings, and adds where it came from", () => {
    expect(goodJson.attributes).toEqual([
      { trait_type: "Series", value: "AZAT" },
      { trait_type: "Number", value: "2" },
      { trait_type: "Migrated from", value: "Ethereum" },
      { trait_type: "Source contract", value: "0x495f947276749Ce646f68AC8c248420045cb7b5e" },
      { trait_type: "Source token ID", value: "123" },
    ]);
    expect(goodJson.properties).toEqual({ files: [{ uri: "https://arweave.net/image", type: "image/png" }], category: "image" });
    expect(metadataJsonProblems(goodJson)).toEqual([]);
  });

  it("names a video's category from its animation", () => {
    const json = successorMetadataJson({
      source: { name: "Loop" },
      image: { uri: AR("poster"), type: "image/jpeg" },
      animation: { uri: AR("video"), type: "video/mp4" },
      provenance: { chainId: 1n, contract: "0x0", tokenId: 1n },
    });
    expect(json.animation_url).toBe(AR("video"));
    expect(json.properties.category).toBe("video");
  });

  it("refuses media that is not stored permanently, such as OpenSea's own API", () => {
    expect(() =>
      successorMetadataJson({ source: { name: "X" }, image: { uri: "https://api.opensea.io/image/1", type: "image/png" }, provenance: { chainId: 1n, contract: "0x0", tokenId: 1n } }),
    ).toThrow(/not stored permanently/);
    expect(() => successorMetadataJson({ source: {}, image: { uri: AR("x"), type: "image/png" }, provenance: { chainId: 1n, contract: "0x0", tokenId: 1n } })).toThrow(/no name/);
  });

  it("flags JSON that marketplaces would show wrongly", () => {
    expect(errors(metadataJsonProblems({ name: "X" }))).toEqual([
      "The metadata has no image, so marketplaces show a blank tile.",
      "properties.files is missing, so some wallets do not know the media type.",
      "properties.category is missing (for example image or video).",
    ]);
    expect(errors(metadataJsonProblems({ ...goodJson, attributes: [{ trait_type: "Number", value: 2 }] }))).toEqual([
      "The attributes must be a list of {trait_type, value} strings, or marketplaces will not show the traits.",
    ]);
    // An image off permanent storage is named once, though it is in properties.files too (a mainnet piece, 2026-11-30).
    const offsite = { ...goodJson, image: "https://example.com/a.png", properties: { files: [{ uri: "https://example.com/a.png", type: "image/png" }, { uri: "https://example.com/b.glb", type: "model/gltf-binary" }], category: "image" } };
    expect(errors(metadataJsonProblems(offsite))).toEqual([
      "The image is not stored permanently (https://example.com/a.png). Store it on Arweave first.",
      "A file is not stored permanently (https://example.com/b.glb).",
    ]);
    expect(isPermanentUri("https://arweave.net/abc")).toBe(true);
    // A file's own subdomain (its ID in base32) is permanent; an Arweave name goes wherever its holder points it.
    expect(isPermanentUri(`https://${"a2".repeat(26)}.arweave.net/${"A".repeat(43)}`)).toBe(true);
    expect(isPermanentUri("https://mydrop.arweave.net/0.json")).toBe(false);
    expect(isPermanentUri(`https://${"a".repeat(51)}.arweave.net/0.json`)).toBe(false);
    expect(isPermanentUri(`ar://${"A".repeat(43)}`)).toBe(true);
    expect(isPermanentUri("ar://mydrop")).toBe(false);
    // Irys's gateway also serves Irys's own chain now, so its URL does not say Arweave.
    expect(isPermanentUri("https://gateway.irys.xyz/abc")).toBe(false);
    expect(isPermanentUri("https://example.com/abc")).toBe(false);
  });

  it("flags a collection page with no picture", () => {
    expect(errors(collectionJsonProblems({ name: "AZAT" }))).toEqual(["The collection metadata has no image, so its marketplace page has no picture."]);
  });
});

describe("marketplace readiness of a Core asset", () => {
  it("passes a successor in its collection with permanent metadata and royalties", () => {
    expect(marketplaceProblems({ asset: asset(), collection: collection(), assetJson: goodJson, collectionJson })).toEqual([]);
  });

  it("refuses an asset outside a collection: Magic Eden lists Core assets only by collection address", () => {
    const problems = errors(marketplaceProblems({ asset: asset({ updateAuthority: { type: "None" } }), assetJson: goodJson }));
    expect(problems[0]).toMatch(/not in a Core collection/);
  });

  it("refuses the wrong collection account, non-permanent URIs and royalty shares that do not add up", () => {
    expect(errors(marketplaceProblems({ asset: asset(), collection: collection({ publicKey: OTHER }), assetJson: goodJson, collectionJson }))[0]).toMatch(/different collection/);
    expect(errors(marketplaceProblems({ asset: asset({ uri: "https://example.com/1.json" }), collection: collection(), assetJson: goodJson, collectionJson }))[0]).toMatch(/not permanent storage/);
    const split = { ...royalties, creators: [{ address: CREATOR, percentage: 60 }] };
    expect(errors(marketplaceProblems({ asset: asset(), collection: collection({ royalties: split }), assetJson: goodJson, collectionJson }))).toEqual(["The royalty creators' shares add up to 60%, not 100%."]);
  });

  it("warns about no royalties, a rule set, and an on-chain name that differs from the JSON", () => {
    const warnings = marketplaceProblems({
      asset: asset({ name: "AZAT 2" }),
      collection: collection({ royalties: { ...royalties, ruleSet: { type: "ProgramAllowList", addresses: [] } } }),
      assetJson: goodJson,
      collectionJson,
    }).map((p) => p.level + ": " + p.message);
    expect(warnings).toEqual([
      'warn: The on-chain name "AZAT 2" differs from the JSON\'s name. Marketplaces show one or the other.',
      "warn: The royalties carry a ProgramAllowList, which can stop marketplace programs not on it from moving the asset.",
    ]);
    expect(marketplaceProblems({ asset: asset(), collection: collection({ royalties: undefined }), assetJson: goodJson, collectionJson })[0].message).toMatch(/No Royalties plugin/);
  });
});

describe("before a successor goes into a Bin", () => {
  const owner = { type: "Owner" as const };
  it("asks for a live listing to be cancelled first", () => {
    expect(prepareForBinIntake(asset({ freezeDelegate: { frozen: true, authority: { type: "Address", address: OTHER }, offset: 0n } }))).toMatchObject({ ready: false, reason: expect.stringMatching(/frozen/) });
    expect(prepareForBinIntake(asset({ transferDelegate: { authority: { type: "Address", address: OTHER }, offset: 0n } }))).toMatchObject({ ready: false, reason: expect.stringMatching(/TransferDelegate is held by/) });
  });

  it("lists the expired delegates a past sale left, for the owner to remove in the retire transaction", () => {
    expect(prepareForBinIntake(asset())).toEqual({ ready: true, remove: [] });
    expect(
      prepareForBinIntake(asset({ freezeDelegate: { frozen: false, authority: owner, offset: 0n }, transferDelegate: { authority: owner, offset: 0n }, burnDelegate: { authority: owner, offset: 0n } })),
    ).toEqual({ ready: true, remove: ["FreezeDelegate", "TransferDelegate", "BurnDelegate"] });
  });
});
