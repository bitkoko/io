// Will a migrated artwork trade on Solana's marketplaces? Checked against the real Metaplex Core program (the pinned
// mainnet binary) on a local validator, on a successor the Gateway program itself minted (M2): a test ERC-721 retired
// on the local Ethereum chain, the attesters' statement recorded, the claim, then the creator sealing the route.
// It is listed and sold the way Core marketplaces do it without escrow (the seller adds a Freeze Delegate and a
// Transfer Delegate held by the marketplace; the marketplace thaws and transfers at the sale). Then: what the sale
// leaves on the asset, and whether it can still go into a Bin (BINS-MIGRATED-ARTWORK-PROFILE §3).
//
// Magic Eden's and Tensor's own programs are not run: they are built on these same Core instructions, and Core
// enforces the rules.
import {
  addPlugin,
  fetchAsset,
  fetchCollection,
  freezeAsset,
  mplCore,
  removePlugin,
  thawAsset,
  transfer,
  updateCollection,
  type AssetV1,
} from "@metaplex-foundation/mpl-core";
import { createSignerFromKeypair, generateSigner, keypairIdentity, publicKey as umiKey, sol, type KeypairSigner, type PublicKey as UmiPublicKey, type Umi } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { fromWeb3JsKeypair } from "@metaplex-foundation/umi-web3js-adapters";
import { PublicKey } from "@solana/web3.js";
import type { Address } from "viem";
import { beforeAll, describe, expect, it } from "vitest";
import { marketplaceProblems, prepareForBinIntake, successorMetadataJson } from "@/migration/marketplace-readiness";
import { routeCollectionStatus, SEALED_AUTHORITY as SEALED } from "@/migration/route-collection";
import { creator, deploy, ERC721, holder as ethHolder, send } from "./evm";
import { addMetadataSet, addSource, at, attest, claim, closeRouteIx, createRoute, ensureGateway, eventually, funded, KIND, piece, retirementAddress, sealRouteIx, sendTx } from "./gateway";

const RPC = process.env.GATEWAY_TEST_SOLANA_RPC!;
let umi: Umi;
let route: UmiPublicKey; // the route PDA, the collection's update authority until sealed
let creatorWallet: KeypairSigner; // the creator's Solana wallet: closes the route, paid the royalties
let holder: KeypairSigner;
let marketplace: KeypairSigner;
let buyer: KeypairSigner;
let collectionSigner: KeypairSigner;
let asset: UmiPublicKey;
let erc721: Address;

const load = () => fetchAsset(umi, asset);
const loadCollection = () => fetchCollection(umi, collectionSigner.publicKey);

beforeAll(async () => {
  umi = createUmi(RPC, "confirmed").use(mplCore());
  const payer = generateSigner(umi);
  umi.use(keypairIdentity(payer));
  await umi.rpc.airdrop(payer.publicKey, sol(100));
  [holder, marketplace, buyer] = Array.from({ length: 3 }, () => generateSigner(umi));

  // The whole migration, through the Gateway program: a reviewed ERC-721, the route the creator signs (its
  // collection held by the route itself, royalties locked to the creator's wallet), a metadata set,
  // the token sent to its retirement address on Ethereum, the statement recorded, the claim.
  await ensureGateway();
  erc721 = await deploy(ERC721);
  await addSource(erc721, KIND.erc721);
  const r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true, name: "Test Route" });
  const artwork = piece(7n, "Test Artwork #7");
  const set = await addMetadataSet(r, [artwork]);
  const recipient = new PublicKey(holder.publicKey);
  const retirement = retirementAddress(r, recipient, 7n);
  await send(ethHolder, erc721, ERC721.abi, "mint", [ethHolder.address, 7n]);
  await send(ethHolder, erc721, ERC721.abi, "safeTransferFrom", [ethHolder.address, retirement, 7n]);
  await claim({ route: r, recipient, ...(await attest(r, retirement, 7n)), piece: artwork, set });

  asset = umiKey(at.successor(retirement, 1n).toBase58());
  route = umiKey(r.route.toBase58());
  collectionSigner = createSignerFromKeypair(umi, fromWeb3JsKeypair(r.collection));
  creatorWallet = createSignerFromKeypair(umi, fromWeb3JsKeypair(r.collectionAuthority));

  // The creator closes the route, and once the claim window has passed anyone seals it: the Gateway hands the
  // collection to the sealed key.
  await sendTx([await closeRouteIx(r, r.collectionAuthority.publicKey)], [r.collectionAuthority]);
  const sealer = await funded();
  await eventually(async () => sendTx([await sealRouteIx(r, sealer.publicKey)], [sealer]));
}, 300_000);

describe("a migrated artwork on Solana's marketplaces", () => {
  it("is a member of its sealed Core collection, which is what Magic Eden lists Core assets by", async () => {
    const [asset, collection] = await Promise.all([load(), loadCollection()]);
    expect(asset.updateAuthority).toEqual({ type: "Collection", address: collectionSigner.publicKey });
    expect(collection.updateAuthority).toBe(SEALED);
    expect(routeCollectionStatus(collection, route)).toEqual({ state: "sealed", paused: false, sealableAt: null, pending: 0, problems: [] });
    expect(asset.owner).toBe(holder.publicKey);
    expect(asset.royalties?.basisPoints).toBe(500); // inherited from the collection, as marketplaces read it

    const assetJson = successorMetadataJson({
      source: { name: "Test Artwork #7", description: "A test piece.", attributes: [{ trait_type: "Edition", value: 1 }] },
      image: { uri: "https://arweave.net/test-image", type: "image/png" },
      provenance: { chainId: 31337n, contract: erc721, tokenId: 7n },
    });
    const collectionJson = { name: "Test Route", description: "Migrated test pieces.", image: "https://arweave.net/test-collection-image" };
    expect(marketplaceProblems({ asset, collection, assetJson, collectionJson }).filter((p) => p.level === "error")).toEqual([]);
  });

  it("can be listed without escrow even though the collection is sealed and the piece and collection carry AddBlocker", async () => {
    // The seller's side of a listing: owner-managed delegates, which AddBlocker does not block.
    await addPlugin(umi, {
      asset: asset,
      collection: collectionSigner.publicKey,
      plugin: { type: "TransferDelegate", authority: { type: "Address", address: marketplace.publicKey } },
      authority: holder,
    }).sendAndConfirm(umi);
    await freezeAsset(umi, { asset: await load(), collection: await loadCollection(), delegate: marketplace.publicKey, authority: holder }).sendAndConfirm(umi);

    const listed = await load();
    expect(listed.freezeDelegate).toMatchObject({ frozen: true, authority: { type: "Address", address: marketplace.publicKey } });
    expect(listed.transferDelegate?.authority).toEqual({ type: "Address", address: marketplace.publicKey });
  });

  it("while listed, the holder cannot move it, so it cannot be retired into a Bin until the listing is cancelled", async () => {
    const listed = await load();
    await expect(
      transfer(umi, { asset: listed, collection: await loadCollection(), newOwner: buyer.publicKey, authority: holder }).sendAndConfirm(umi),
    ).rejects.toThrow();
    expect(prepareForBinIntake(listed)).toMatchObject({ ready: false });
  });

  it("the marketplace sells it: thaw and transfer in one transaction, signed only by the marketplace", async () => {
    const [listed, collection] = await Promise.all([load(), loadCollection()]);
    await thawAsset(umi, { asset: listed, collection, delegate: marketplace })
      .add(transfer(umi, { asset: listed, collection, newOwner: buyer.publicKey, authority: marketplace }))
      .sendAndConfirm(umi);

    const sold = await load();
    expect(sold.owner).toBe(buyer.publicKey);
    // Still the same artwork, in the same collection, with the same provenance.
    expect(sold.updateAuthority).toEqual({ type: "Collection", address: collectionSigner.publicKey });
    expect(sold.name).toBe("Test Artwork #7");
    expect(sold.uri).toBe(piece(7n, "Test Artwork #7").uri);
    expect(sold.attributes?.attributeList).toContainEqual({ key: "bitkoko.spec", value: "gateway-v1" });
  });

  it("the sale leaves both delegates on the asset, with their authority back with the new owner", async () => {
    const sold = await load();
    expect(sold.freezeDelegate).toMatchObject({ frozen: false, authority: { type: "Owner" } });
    expect(sold.transferDelegate?.authority).toEqual({ type: "Owner" });
    // The old marketplace can no longer move it.
    await expect(
      transfer(umi, { asset: sold, collection: await loadCollection(), newOwner: holder.publicKey, authority: marketplace }).sendAndConfirm(umi),
    ).rejects.toThrow();
  });

  it("the new owner removes what the listing left, and the artwork is back in the shape a Bin accepts", async () => {
    const sold = await load();
    const prep = prepareForBinIntake(sold);
    expect(prep).toEqual({ ready: true, remove: ["FreezeDelegate", "TransferDelegate"] });

    const collection = collectionSigner.publicKey;
    let tx = removePlugin(umi, { asset: asset, collection, plugin: { type: "FreezeDelegate" }, authority: buyer });
    tx = tx.add(removePlugin(umi, { asset: asset, collection, plugin: { type: "TransferDelegate" }, authority: buyer }));
    await tx.sendAndConfirm(umi);

    const clean: AssetV1 = await load();
    expect(clean.freezeDelegate).toBeUndefined();
    expect(clean.transferDelegate).toBeUndefined();
    expect(prepareForBinIntake(clean)).toEqual({ ready: true, remove: [] });
    expect(clean.attributes).toBeDefined();
    expect(clean.immutableMetadata).toBeDefined();
  });

  it("nobody can change the sealed collection, the creator included", async () => {
    await expect(
      updateCollection(umi, { collection: collectionSigner.publicKey, name: "Renamed", authority: creatorWallet }).sendAndConfirm(umi),
    ).rejects.toThrow(/Invalid Authority/);
    expect((await loadCollection()).name).toBe("Test Route");
  });
});
