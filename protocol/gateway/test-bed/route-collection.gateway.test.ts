// Who controls a migrated collection, checked against the real Metaplex Core program (GATEWAY-SPEC §8).
//
// The route itself (the Gateway's route PDA) holds the collection's update authority until the route is sealed, and
// mints as it. Whoever holds that authority can attach an Oracle that vetoes transfers (AddBlocker does not stop it)
// or hand the collection to someone else, either of which would strand a holder who retired before the creator
// closed the route (Codex review G3). So the creator's wallet holds nothing on the collection, and only the program
// can act as the route; it has no instruction that does either, and seals the route after the claim window.
//
// The Gateway here is a keypair standing in for its route PDA, to probe Core's own rules. The Gateway program's own
// minting, closing and sealing are tested in gateway.gateway.test.ts.
import {
  addCollectionPlugin,
  CheckResult,
  create,
  createCollection,
  fetchAsset,
  fetchCollection,
  mplCore,
  removeCollectionPlugin,
  transfer,
  update,
  updateCollection,
  updateCollectionPlugin,
  updatePlugin,
} from "@metaplex-foundation/mpl-core";
import { generateSigner, keypairIdentity, publicKey, sol, type KeypairSigner, type Umi } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { beforeAll, describe, expect, it } from "vitest";
import { routeCollectionStatus, routeCollectionPlugins, successorPlugins } from "@/migration/route-collection";

const RPC = process.env.GATEWAY_TEST_SOLANA_RPC!;
const SEALED = publicKey("6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr");

let umi: Umi;
let creator: KeypairSigner; // the creator's Solana wallet: paid the royalties, holds nothing on the collection
let gateway: KeypairSigner; // stands in for the route PDA, the collection's update authority until sealed
let holder: KeypairSigner;
let other: KeypairSigner;
let collection: KeypairSigner;
let oracleBase: KeypairSigner;

const loadCollection = () => fetchCollection(umi, collection.publicKey);
const oracle = () => ({ type: "Oracle" as const, baseAddress: oracleBase.publicKey, lifecycleChecks: { transfer: [CheckResult.CAN_REJECT] }, resultsOffset: { type: "Anchor" as const } });

async function mint(signer: KeypairSigner, name: string) {
  const asset = generateSigner(umi);
  await create(umi, {
    asset,
    collection: await loadCollection(),
    authority: signer,
    owner: holder.publicKey,
    name,
    uri: `https://arweave.net/${name}`,
    plugins: successorPlugins([{ key: "bitkoko.spec", value: "gateway-v1" }]),
  }).sendAndConfirm(umi);
  return asset;
}

let first: KeypairSigner;
const loadFirst = () => fetchAsset(umi, first.publicKey);

beforeAll(async () => {
  umi = createUmi(RPC, "confirmed").use(mplCore());
  const payer = generateSigner(umi);
  umi.use(keypairIdentity(payer));
  await umi.rpc.airdrop(payer.publicKey, sol(100));
  [creator, gateway, holder, other, collection, oracleBase] = Array.from({ length: 6 }, () => generateSigner(umi));

  await createCollection(umi, {
    collection,
    name: "Test Route",
    uri: "https://arweave.net/route",
    updateAuthority: gateway.publicKey,
    plugins: routeCollectionPlugins({ royaltyBasisPoints: 500, royaltyWallet: creator.publicKey }),
  }).sendAndConfirm(umi);
}, 120_000);

describe("a route collection while the route holds it", () => {
  it("has the route as update authority, no delegate, and royalties locked to the creator's wallet", async () => {
    const c = await loadCollection();
    expect(c.updateAuthority).toBe(gateway.publicKey);
    expect(c.updateDelegate).toBeUndefined();
    expect(routeCollectionStatus(c, gateway.publicKey)).toEqual({ state: "open", paused: false, sealableAt: null, pending: 0, problems: [] });
  });

  it("lets the Gateway mint successors on its own, as the update authority", async () => {
    first = await mint(gateway, "piece-1");
    const a = await loadFirst();
    expect(a.updateAuthority).toEqual({ type: "Collection", address: collection.publicKey });
    expect(a.owner).toBe(holder.publicKey);
  });

  it("does not let the creator mint, change a successor, change the collection or take it", async () => {
    const [a, c] = await Promise.all([loadFirst(), loadCollection()]);
    await expect(mint(creator, "by-the-creator")).rejects.toThrow(/approved this operation/);
    await expect(update(umi, { asset: a, collection: c, name: "Renamed", authority: creator }).sendAndConfirm(umi)).rejects.toThrow(/Invalid Authority/);
    await expect(
      updatePlugin(umi, { asset: first.publicKey, collection: collection.publicKey, plugin: { type: "Attributes", attributeList: [] }, authority: creator }).sendAndConfirm(umi),
    ).rejects.toThrow(/approved this operation/);
    await expect(
      updateCollectionPlugin(umi, { collection: collection.publicKey, plugin: { type: "Royalties", basisPoints: 9000, creators: [{ address: creator.publicKey, percentage: 100 }], ruleSet: { type: "None" } }, authority: creator }).sendAndConfirm(umi),
    ).rejects.toThrow(/Invalid Authority/);
    await expect(updateCollection(umi, { collection: collection.publicKey, newUpdateAuthority: creator.publicKey, authority: creator }).sendAndConfirm(umi)).rejects.toThrow(/Invalid Authority/);
    expect((await loadFirst()).name).toBe("piece-1");
  });

  it("does not let the creator attach a transfer veto (an Oracle), which only the update authority can, and AddBlocker does not stop", async () => {
    await expect(addCollectionPlugin(umi, { collection: collection.publicKey, plugin: oracle(), authority: creator }).sendAndConfirm(umi)).rejects.toThrow(/Invalid Authority/);
    // Whoever holds the update authority could: the reason only the program, which has no such instruction, holds it.
    await addCollectionPlugin(umi, { collection: collection.publicKey, plugin: oracle(), authority: gateway }).sendAndConfirm(umi);
    const c = await loadCollection();
    expect(routeCollectionStatus(c, gateway.publicKey).problems).toContain("An external plugin adapter is attached to the collection: it can reject transfers of every piece.");
    // The veto is real: with it attached, the holder cannot move their own piece.
    await expect(transfer(umi, { asset: await loadFirst(), collection: c, newOwner: other.publicKey, authority: holder }).sendAndConfirm(umi)).rejects.toThrow();
    await removeCollectionPlugin(umi, { collection: collection.publicKey, plugin: { type: "Oracle", baseAddress: oracleBase.publicKey }, authority: gateway }).sendAndConfirm(umi);
    expect((await loadCollection()).oracles ?? []).toHaveLength(0);
  });
});

describe("sealing the route", () => {
  it("is one update by the route: the update authority moves to the sealed key", async () => {
    await updateCollection(umi, { collection: collection.publicKey, newUpdateAuthority: SEALED, authority: gateway }).sendAndConfirm(umi);
    const c = await loadCollection();
    expect(c.updateAuthority).toBe(SEALED);
    expect(routeCollectionStatus(c, gateway.publicKey)).toEqual({ state: "sealed", paused: false, sealableAt: null, pending: 0, problems: [] });
  });

  it("leaves nobody able to mint, rename the collection or attach a veto", async () => {
    await expect(mint(gateway, "piece-2")).rejects.toThrow(/approved this operation/);
    await expect(mint(creator, "piece-3")).rejects.toThrow(/approved this operation/);
    await expect(updateCollection(umi, { collection: collection.publicKey, name: "Renamed", authority: gateway }).sendAndConfirm(umi)).rejects.toThrow(/Invalid Authority/);
    await expect(addCollectionPlugin(umi, { collection: collection.publicKey, plugin: oracle(), authority: gateway }).sendAndConfirm(umi)).rejects.toThrow(/Invalid Authority/);
  });

  it("and holders still move their pieces freely", async () => {
    await transfer(umi, { asset: await loadFirst(), collection: await loadCollection(), newOwner: other.publicKey, authority: holder }).sendAndConfirm(umi);
    expect((await loadFirst()).owner).toBe(other.publicKey);
  });
});
