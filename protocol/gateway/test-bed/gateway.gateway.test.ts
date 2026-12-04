// M2: the Gateway program end to end on the two-chain test bed (docs/GATEWAY-SPEC.md, PROTOCOL-PLAN §14).
// Ethereum is a local anvil with a test ERC-721, a test ERC-1155 and the OpenSea Shared Storefront compiled from its
// verified source. Solana is a local validator running the real Metaplex Core and the freshly built Gateway.
// Each refusal is checked against the program's own error, and each next to the claim that does succeed.
import { addCollectionPlugin, CheckResult, fetchAsset, fetchCollection, mplCore, updateCollection } from "@metaplex-foundation/mpl-core";
import { createSignerFromKeypair, publicKey as umiKey, signerIdentity } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { fromWeb3JsKeypair } from "@metaplex-foundation/umi-web3js-adapters";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { encodeFunctionData, getAddress, hashMessage, hexToBytes, type Address } from "viem";
import { beforeAll, describe, expect, it } from "vitest";
import { signStatement } from "@/migration/attester";
import { copiesPerClaim } from "@/migration/claim-limits";
import { solanaClock } from "@/migration/flow";
import { balanceStatementDigest, type BalanceStatement } from "@/migration/gateway-encoding";
import { MAX_STATEMENT_AGE_SECONDS, pendingAttesterChange } from "@/migration/gateway-program";
import { SEALED_AUTHORITY } from "@/migration/route-collection";
import { anvil, client, wallet as ethereumWallet, creator, deploy, ERC1155, ERC721, holder, outsider, read, REGISTRY, RETIRE_DEADLINE_SECONDS, ROUTER, send, STOREFRONT, storefrontId, TEMPLATE_URI } from "./evm";
import { routerData } from "@/migration/retirement-router";
import {
  addMetadataSet,
  addSource,
  addSourceInstruction,
  admin,
  at,
  attest,
  claim,
  claimRefusal,
  CLAIM_WINDOW_SECONDS,
  closeRouteIx,
  connection,
  createRoute,
  ensureGateway,
  eventually,
  claimTransaction,
  reserve,
  reserveRefusal,
  settle,
  settleRefusal,
  recordRefusal,
  funded,
  KIND,
  piece,
  program,
  record,
  refusal,
  retirementAddress,
  routeTransaction,
  sealRouteIx,
  sendTx,
  THRESHOLD,
  attesterKeys,
  attesterPublicKeys,
  type Route,
} from "./gateway";

const umi = createUmi(process.env.GATEWAY_TEST_SOLANA_RPC!, "confirmed").use(mplCore());
const DEVNET_GENESIS = new PublicKey("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG").toBytes();
const wallet = () => Keypair.generate().publicKey;
const untilSolanaClock = (seconds: number) =>
  eventually(async () => {
    if ((await solanaClock(connection)) <= seconds) throw new Error("Waiting for Solana's clock");
  });

let erc721: Address;
let erc1155: Address;
let storefront: Address;

beforeAll(async () => {
  await ensureGateway();
  const registry = await deploy(REGISTRY);
  [erc721, erc1155, storefront] = [await deploy(ERC721), await deploy(ERC1155), await deploy(STOREFRONT, ["Test Storefront", "TSTORE", registry, TEMPLATE_URI])];
  await addSource(erc721, KIND.erc721);
  await addSource(erc1155, KIND.erc1155(5));
  await addSource(storefront, KIND.creatorEncoded);
}, 300_000);

/** Retires an ERC-721 token for `recipient` on route `r`: minted to the holder, sent to its retirement address. */
async function retire721(r: Route, tokenId: bigint, recipient: PublicKey, to = retirementAddress(r, recipient, tokenId)) {
  await send(holder, erc721, ERC721.abi, "mint", [holder.address, tokenId]);
  await send(holder, erc721, ERC721.abi, "safeTransferFrom", [holder.address, to, tokenId]);
  return to;
}

describe("the Gateway's configuration", () => {
  it("holds this cluster's genesis hash and the attesters, and only the admin adds reviewed sources", async () => {
    const config = await program.account.config.fetch(at.config);
    expect(Uint8Array.from(config.genesisHash)).toEqual(new PublicKey(await connection.getGenesisHash()).toBytes());
    expect(config.attesters.map((a) => Uint8Array.from(a))).toEqual(attesterPublicKeys);
    expect(config.threshold).toBe(THRESHOLD);
    expect(config.admin.equals(admin.publicKey)).toBe(true);

    const stranger = await funded();
    const contract = await deploy(ERC721);
    expect(await refusal([await addSourceInstruction(contract, KIND.erc721, stranger.publicKey)], [stranger])).toContain("NotAdmin");
  });
});

describe("opening a route", () => {
  it("on the Shared Storefront needs only the creator's signature, and records exactly what was signed", async () => {
    const t = await routeTransaction({ contract: storefront, kind: KIND.creatorEncoded, creator });
    await sendTx(t.instructions, t.signers);
    const route = await program.account.route.fetch(t.setup.route);
    expect(Uint8Array.from(route.creator)).toEqual(hexToBytes(creator.address));
    expect(route.collectionAuthority.equals(t.setup.collectionAuthority.publicKey)).toBe(true);
    expect(route.royaltyBasisPoints).toBe(500);
    expect(route.royaltyWallet.equals(t.setup.collectionAuthority.publicKey)).toBe(true);
    expect(Uint8Array.from(route.authorizationDigest)).toEqual(hexToBytes(hashMessage(t.message)));
    expect(t.message.split("\n")).toHaveLength(15);
  });

  it("is refused when the authorization is signed by anyone but the named creator", async () => {
    const t = await routeTransaction({ contract: storefront, kind: KIND.creatorEncoded, creator, signer: outsider });
    expect(await refusal(t.instructions, t.signers)).toContain("BadCreatorSignature");
  });

  it("on an ERC-721 contract needs the admin as well, after the contract's review", async () => {
    const without = await routeTransaction({ contract: erc721, kind: KIND.erc721, creator });
    expect(await refusal(without.instructions, without.signers)).toContain("AdminRequired");
    const r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    expect((await program.account.route.fetch(r.route)).collection.equals(r.collection.publicKey)).toBe(true);
  });

  it("is refused for a collection of any other shape", async () => {
    const none = { type: "None" as const };
    const shapes = {
      "a delegate (it could mint or change the collection)": (route: PublicKey) => [
        { type: "UpdateDelegate" as const, additionalDelegates: [], authority: { type: "Address" as const, address: umiKey(route.toBase58()) } },
        { type: "AddBlocker" as const, authority: none },
      ],
      "no AddBlocker": () => [],
      "royalties that can change": (_route: PublicKey, authority: PublicKey) => [
        { type: "Royalties" as const, basisPoints: 500, creators: [{ address: umiKey(authority.toBase58()), percentage: 100 }], ruleSet: { type: "None" as const } },
        { type: "AddBlocker" as const, authority: none },
      ],
      "a permanent freeze delegate": () => [
        { type: "PermanentFreezeDelegate" as const, frozen: false, authority: { type: "UpdateAuthority" as const } },
        { type: "AddBlocker" as const, authority: none },
      ],
    };
    for (const [what, plugins] of Object.entries(shapes)) {
      const t = await routeTransaction({ contract: storefront, kind: KIND.creatorEncoded, creator, plugins, royaltyBasisPoints: 0 });
      expect(await refusal(t.instructions, t.signers), what).toContain("CollectionShape");
    }
  });

  it("is refused for a collection the creator's wallet holds: whoever holds it could strand a retirement (G3)", async () => {
    const t = await routeTransaction({ contract: storefront, kind: KIND.creatorEncoded, creator, heldBy: "creator" });
    expect(await refusal(t.instructions, t.signers)).toContain("WrongCollectionAuthority");
  });
});

/** A stranger sends the least an account may hold to each address: anyone can compute a successor's address beforehand. */
async function giftTo(addresses: PublicKey[]) {
  const stranger = await funded();
  const lamports = await connection.getMinimumBalanceForRentExemption(0);
  await sendTx(addresses.map((toPubkey) => SystemProgram.transfer({ fromPubkey: stranger.publicKey, toPubkey, lamports })), [stranger]);
}

describe("claiming a migrated ERC-721", () => {
  let r: Route;
  const pieces = [7n, 8n, 9n, 10n, 11n, 12n, 13n].map((id) => piece(id, `Gateway Test #${id}`));
  let set: Awaited<ReturnType<typeof addMetadataSet>>;

  beforeAll(async () => {
    r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    set = await addMetadataSet(r, pieces);
  });

  it("mints one locked successor, with its provenance, to the recipient the retirement named", async () => {
    const recipient = wallet();
    const retirement = await retire721(r, 7n, recipient);
    const { statement, signatures } = await attest(r, retirement, 7n);
    expect(statement.quantity).toBe(1n);
    await claim({ route: r, recipient, statement, signatures, piece: pieces[0], set });

    const asset = await fetchAsset(umi, umiKey(at.successor(retirement, 1n).toBase58()));
    expect(asset.owner).toBe(recipient.toBase58());
    expect(asset.updateAuthority).toEqual({ type: "Collection", address: r.collection.publicKey.toBase58() });
    expect([asset.name, asset.uri]).toEqual([pieces[0].name, pieces[0].uri]);
    expect(asset.immutableMetadata?.authority.type).toBe("None");
    expect(asset.addBlocker?.authority.type).toBe("None");
    expect(asset.attributes?.authority.type).toBe("None");
    const attributes = Object.fromEntries(asset.attributes!.attributeList.map((a) => [a.key, a.value]));
    expect(attributes).toEqual({
      "bitkoko.spec": "gateway-v1",
      "bitkoko.source_chain": "31337",
      "bitkoko.source_contract": getAddress(erc721), // with its EIP-55 checksum
      "bitkoko.source_standard": "ERC-721",
      "bitkoko.source_token_id": "7",
      "bitkoko.retirement_address": retirement,
      "bitkoko.statement_block": statement.blockNumber.toString(),
      "bitkoko.statement_block_hash": statement.blockHash,
      "bitkoko.metadata_sha256": Buffer.from(pieces[0].content).toString("hex"),
      "bitkoko.copy": "1 of 1",
    });
    const ledger = await program.account.migrationLedger.fetch(at.ledger(retirement));
    expect([ledger.claimed.toNumber(), ledger.recipient.equals(recipient), ledger.route.equals(r.route)]).toEqual([1, true, true]);

    // Royalties come from the collection, where nobody can change them.
    expect((await fetchCollection(umi, umiKey(r.collection.publicKey.toBase58()))).royalties?.basisPoints).toBe(500);
  });

  it("a stranger's SOL at the successor's future address cannot block its claim", async () => {
    const recipient = wallet();
    const retirement = await retire721(r, 13n, recipient);
    const successor = at.successor(retirement, 1n);
    await giftTo([successor]);
    await claim({ route: r, recipient, ...(await attest(r, retirement, 13n)), piece: pieces[6], set });
    expect((await fetchAsset(umi, umiKey(successor.toBase58()))).owner).toBe(recipient.toBase58());
  });

  it("refuses the same retirement a second time: its one copy is claimed, so the migration is settled", async () => {
    const recipient = wallet();
    const retirement = await retire721(r, 8n, recipient);
    const proven = await attest(r, retirement, 8n);
    await claim({ route: r, recipient, ...proven, piece: pieces[1], set });
    expect(await claimRefusal({ route: r, recipient, ...proven, piece: pieces[1], set })).toContain("AlreadySettled");
  });

  it("records no forged attestation: too few signers, one signer twice, outsiders' keys, an edited statement", async () => {
    const recipient = wallet();
    const retirement = await retire721(r, 9n, recipient);
    const { statement } = await attest(r, retirement, 9n);
    const outsiders = [ed25519.utils.randomPrivateKey(), ed25519.utils.randomPrivateKey()];

    expect(await recordRefusal(statement, [signStatement(statement, attesterKeys[1])])).toContain("NotEnoughAttesters");
    expect(await recordRefusal(statement, [signStatement(statement, attesterKeys[0]), signStatement(statement, attesterKeys[0])])).toContain("NotEnoughAttesters");
    expect(await recordRefusal(statement, outsiders.map((k) => signStatement(statement, k)))).toContain("NotEnoughAttesters");
    // A statement nobody recorded cannot be claimed against.
    expect(await claimRefusal({ route: r, recipient, statement, piece: pieces[2], set })).toMatch(/AccountNotInitialized|3012/);

    // Token 10 was never retired: its address holds nothing, and the attesters say so (quantity 0). The same
    // statement with the quantity edited to 1, under their real signatures over the true one, is not recorded.
    const empty = retirementAddress(r, recipient, 10n);
    const truth = await attest(r, empty, 10n);
    expect(truth.statement.quantity).toBe(0n);
    const edited = { ...truth.statement, quantity: 1n };
    expect(await recordRefusal(edited, truth.signatures, hexToBytes(balanceStatementDigest(truth.statement)))).toContain("NotEnoughAttesters");
    // The true statement can be recorded, and proves nothing to claim.
    expect(await claimRefusal({ route: r, recipient, ...truth, piece: pieces[3], set })).toContain("OverClaim");

    // Two real attesters: the claim goes through.
    await claim({ route: r, recipient, statement, signatures: [signStatement(statement, attesterKeys[1]), signStatement(statement, attesterKeys[2])], piece: pieces[2], set });
  });

  it("refuses a retirement made for another deployment, another cluster or another recipient", async () => {
    const recipient = wallet();
    // Retired to the address this route would have on devnet's Gateway: a real transfer, attested truthfully. No
    // migration can be registered at it here (the program derives the address itself), so nothing can be claimed.
    const devnet = retirementAddress(r, recipient, 10n, { genesisHash: DEVNET_GENESIS, gatewayProgram: program.programId.toBytes() });
    await retire721(r, 10n, recipient, devnet);
    const onDevnet = await attest(r, devnet, 10n);
    expect(onDevnet.statement.quantity).toBe(1n);
    expect(await reserveRefusal({ route: r, recipient, tokenId: 10n, piece: pieces[3], set, retirementAddress: devnet })).toContain("WrongReservation");
    expect(await claimRefusal({ route: r, recipient, ...onDevnet, piece: pieces[3], set })).toMatch(/AccountNotInitialized|3012/);

    // Retired for another Gateway program on this cluster: the same.
    const otherProgram = retirementAddress(r, recipient, 11n, { genesisHash: new PublicKey(await connection.getGenesisHash()).toBytes(), gatewayProgram: new Uint8Array(32).fill(0x11) });
    await retire721(r, 11n, recipient, otherProgram);
    expect(await reserveRefusal({ route: r, recipient, tokenId: 11n, piece: pieces[4], set, retirementAddress: otherProgram })).toContain("WrongReservation");
    expect(await claimRefusal({ route: r, recipient, ...(await attest(r, otherProgram, 11n)), piece: pieces[4], set })).toMatch(/AccountNotInitialized|3012/);

    // Registered and retired for one recipient, claimed for another.
    const named = wallet();
    await reserve({ route: r, recipient: named, tokenId: 12n, piece: pieces[5], set });
    const retirement = await retire721(r, 12n, named);
    const proven = await attest(r, retirement, 12n);
    expect(await claimRefusal({ route: r, recipient: wallet(), ...proven, piece: pieces[5], set })).toContain("WrongRetirementAddress");
    await claim({ route: r, recipient: named, ...proven, piece: pieces[5], set });
  });

  it("refuses metadata the route did not approve, or approved for another token", async () => {
    const r2 = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    const approved = [piece(20n, "Approved #20"), piece(21n, "Approved #21")];
    const set2 = await addMetadataSet(r2, approved);
    const recipient = wallet();
    const retirement = await retire721(r2, 20n, recipient);
    const proven = await attest(r2, retirement, 20n);
    const base = { route: r2, recipient, ...proven, set: set2 };

    expect(await claimRefusal({ ...base, piece: { ...approved[0], name: "Approved #20 (renamed)" } })).toContain("MetadataNotApproved");
    expect(await claimRefusal({ ...base, piece: { ...approved[0], uri: "https://arweave.net/elsewhere" } })).toContain("MetadataNotApproved");
    // Token 21's approved metadata, with its own valid proof, does not fit token 20.
    expect(await claimRefusal({ ...base, piece: approved[1], set: { ...set2, proof: () => set2.proof(approved[1]) } })).toContain("MetadataNotApproved");
    // Nor does a set's root with no proof, or another route's set.
    expect(await claimRefusal({ ...base, piece: approved[0], set: { ...set2, proof: () => [] } })).toContain("MetadataNotApproved");
    await claim({ ...base, piece: approved[0] });
  });
});

describe("claiming ERC-1155 editions", () => {
  it("claims part now and the rest later, never more than retired, never more than the token allows", async () => {
    const r = await createRoute({ contract: erc1155, kind: KIND.erc1155(5), creator, withAdmin: true });
    const edition = piece(5n, "Edition #5");
    const set = await addMetadataSet(r, [edition]);
    const recipient = wallet();
    const retirement = retirementAddress(r, recipient, 5n);
    await send(holder, erc1155, ERC1155.abi, "mint", [holder.address, 5n, 10n]);
    await send(holder, erc1155, ERC1155.abi, "safeTransferFrom", [holder.address, retirement, 5n, 3n, "0x"]);

    const three = await attest(r, retirement, 5n);
    expect(three.statement.quantity).toBe(3n);
    await claim({ route: r, recipient, ...three, piece: edition, set, count: 2 });
    expect(await claimRefusal({ route: r, recipient, ...three, piece: edition, set, count: 2 })).toContain("OverClaim");
    await claim({ route: r, recipient, ...three, piece: edition, set, count: 1 });

    // Three more retired: six in the address, but the reviewed limit for this contract is five copies per token.
    await send(holder, erc1155, ERC1155.abi, "safeTransferFrom", [holder.address, retirement, 5n, 3n, "0x"]);
    const six = await attest(r, retirement, 5n);
    expect(six.statement.quantity).toBe(6n);
    expect(await claimRefusal({ route: r, recipient, ...six, piece: edition, set, count: 3 })).toContain("OverClaim");
    await claim({ route: r, recipient, ...six, piece: edition, set, count: 2 });

    expect((await program.account.migrationLedger.fetch(at.ledger(retirement))).claimed.toNumber()).toBe(5);
    const copies = await Promise.all([1n, 2n, 3n, 4n, 5n].map((n) => fetchAsset(umi, umiKey(at.successor(retirement, n).toBase58()))));
    expect(copies.map((a) => a.attributes!.attributeList.find((x) => x.key === "bitkoko.copy")!.value)).toEqual(["1 of 5", "2 of 5", "3 of 5", "4 of 5", "5 of 5"]);
    expect(copies.every((a) => a.owner === recipient.toBase58())).toBe(true);
  });
});

describe("Shared Storefront routes", () => {
  it("accept only the route creator's token IDs, up to each one's own maximum supply", async () => {
    const r = await createRoute({ contract: storefront, kind: KIND.creatorEncoded, creator });
    const id = storefrontId(creator.address, 3n, 2n); // index 3, at most two copies
    const item = piece(id, "Storefront #3");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    const retirement = retirementAddress(r, recipient, id);
    // The creator's unminted copies are minted straight into the retirement address, with empty data (§3).
    await send(creator, storefront, STOREFRONT.abi, "safeTransferFrom", [creator.address, retirement, id, 2n, "0x"]);
    await claim({ route: r, recipient, ...(await attest(r, retirement, id)), piece: item, set, count: 2 });
    expect((await fetchAsset(umi, umiKey(at.successor(retirement, 2n).toBase58()))).attributes!.attributeList.at(-1)!.value).toBe("2 of 2");

    // Another creator's item, retired to an address on this route, is not this route's to migrate.
    const foreign = storefrontId(outsider.address, 1n, 1n);
    const foreignRetirement = retirementAddress(r, recipient, foreign);
    await send(outsider, storefront, STOREFRONT.abi, "safeTransferFrom", [outsider.address, foreignRetirement, foreign, 1n, "0x"]);
    expect(await claimRefusal({ route: r, recipient, ...(await attest(r, foreignRetirement, foreign)), piece: piece(foreign, "Foreign"), set })).toContain("WrongCreator");
  });

  it("Grok E1, fixed: a creator who hands their role to a retirement address gets no successor for copies never minted", async () => {
    const r = await createRoute({ contract: storefront, kind: KIND.creatorEncoded, creator });
    const id = storefrontId(creator.address, 4n, 5n); // five copies, none minted
    const item = piece(id, "Phantom #4");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    const retirement = retirementAddress(r, recipient, id);
    // The Storefront counts unminted copies as held by whoever has the creator role, and the creator may give it away.
    await send(creator, storefront, STOREFRONT.abi, "setCreator", [id, retirement]);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [retirement, id])).toBe(5n);
    const attested = await attest(r, retirement, id);
    const refused = await claimRefusal({ route: r, recipient, ...attested, piece: item, set, count: 5 });
    expect(attested.statement.quantity).toBe(0n);
    expect(refused).toContain("OverClaim");
  });

  it("mints ten copies in one claim from a set of 128 approved pieces, the largest set that leaves room for ten", async () => {
    const r = await createRoute({ contract: storefront, kind: KIND.creatorEncoded, creator });
    const ids = Array.from({ length: 128 }, (_, i) => storefrontId(creator.address, 100n + BigInt(i), 10n));
    // Real Arweave URIs are 63 characters: "https://arweave.net/" and a 43-character transaction ID.
    const items = ids.map((id, i) => ({ ...piece(id, `Edition #${i}`), uri: `https://arweave.net/${Buffer.from(piece(id, `${i}`).content).toString("base64url").slice(0, 43)}` }));
    const set = await addMetadataSet(r, items);
    expect(set.proof(items[77])).toHaveLength(7);
    const recipient = wallet();
    const retirement = retirementAddress(r, recipient, ids[77]);
    await send(creator, storefront, STOREFRONT.abi, "safeTransferFrom", [creator.address, retirement, ids[77], 10n, "0x"]);
    const signature = await claim({ route: r, recipient, ...(await attest(r, retirement, ids[77])), piece: items[77], set, count: 10 });
    const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const steps = tx!.transaction.message.compiledInstructions.length + tx!.meta!.innerInstructions!.reduce((n, i) => n + i.instructions.length, 0);
    console.log(`Ten copies in one claim: ${tx!.transaction.message.serialize().length + 65} bytes, ${tx!.meta!.computeUnitsConsumed} compute units, ${steps} of 64 instructions.`);
    expect(tx!.meta!.computeUnitsConsumed).toBeLessThan(1_400_000);
    expect((await program.account.migrationLedger.fetch(at.ledger(retirement))).claimed.toNumber()).toBe(10);
  });

  it("mints the eight copies the app claims at once when a stranger sent SOL to every address, then the rest", async () => {
    const r = await createRoute({ contract: storefront, kind: KIND.creatorEncoded, creator });
    const id = storefrontId(creator.address, 300n, 10n);
    const item = piece(id, "Edition of ten");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    const retirement = retirementAddress(r, recipient, id);
    await send(creator, storefront, STOREFRONT.abi, "safeTransferFrom", [creator.address, retirement, id, 10n, "0x"]);
    await giftTo(Array.from({ length: 10 }, (_, i) => at.successor(retirement, BigInt(i + 1))));
    const signature = await claim({ route: r, recipient, ...(await attest(r, retirement, id)), piece: item, set, count: copiesPerClaim(item.name, item.uri, 0) });
    const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const steps = tx!.transaction.message.compiledInstructions.length + tx!.meta!.innerInstructions!.reduce((n, i) => n + i.instructions.length, 0);
    console.log(`Eight copies at gifted addresses: ${tx!.meta!.computeUnitsConsumed} compute units, ${steps} of 64 instructions.`);
    expect(steps).toBeLessThanOrEqual(60); // room for the Gate's price and a wallet's own checks
    expect((await program.account.migrationLedger.fetch(at.ledger(retirement))).claimed.toNumber()).toBe(8);
    await claim({ route: r, recipient, ...(await attest(r, retirement, id)), piece: item, set, count: 2 });
    expect((await program.account.migrationLedger.fetch(at.ledger(retirement))).claimed.toNumber()).toBe(10);
  });
});

describe("a route's life", () => {
  let r: Route;
  const items = [30n, 31n, 32n, 33n, 34n, 35n].map((id) => piece(id, `Life #${id}`));
  let set: Awaited<ReturnType<typeof addMetadataSet>>;
  const pause = async (paused: boolean) =>
    sendTx([await program.methods.setRoutePaused(paused).accountsStrict({ admin: admin.publicKey, config: at.config, route: r.route }).instruction()], [admin]);

  beforeAll(async () => {
    r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    set = await addMetadataSet(r, items);
  });

  it("a paused route takes no claims until the admin resumes it", async () => {
    const recipient = wallet();
    const proven = await attest(r, await retire721(r, 30n, recipient), 30n);
    await pause(true);
    expect(await claimRefusal({ route: r, recipient, ...proven, piece: items[0], set })).toContain("RoutePaused");
    await pause(false);
    await claim({ route: r, recipient, ...proven, piece: items[0], set });
  });

  it("leaves nobody able to attach a transfer veto: the route, not the creator, holds the collection", async () => {
    const recipient = wallet();
    const proven = await attest(r, await retire721(r, 31n, recipient), 31n);
    const creatorUmi = createUmi(process.env.GATEWAY_TEST_SOLANA_RPC!, "confirmed").use(mplCore()).use(signerIdentity(createSignerFromKeypair(umi, fromWeb3JsKeypair(r.collectionAuthority))));
    const oracle = { type: "Oracle" as const, baseAddress: umiKey(wallet().toBase58()), lifecycleChecks: { transfer: [CheckResult.CAN_REJECT] }, resultsOffset: { type: "Anchor" as const } };
    await expect(addCollectionPlugin(creatorUmi, { collection: umiKey(r.collection.publicKey.toBase58()), plugin: oracle }).sendAndConfirm(creatorUmi)).rejects.toThrow();
    await claim({ route: r, recipient, ...proven, piece: items[1], set });
  });

  it("takes no claim on a statement recorded before the attester set was replaced; only the admin replaces it", async () => {
    const recipient = wallet();
    const proven = await attest(r, await retire721(r, 33n, recipient), 33n);
    await record(proven.statement, proven.signatures);
    const setAttesters = async (signer: Keypair) =>
      program.methods.setAttesters(attesterPublicKeys.map((k) => Array.from(k)), THRESHOLD).accountsStrict({ admin: signer.publicKey, config: at.config }).instruction();
    const stranger = await funded();
    expect(await refusal([await setAttesters(stranger)], [stranger])).toContain("NotAdmin");
    const before = (await program.account.config.fetch(at.config)).attesterEpoch;
    await sendTx([await setAttesters(admin)], [admin]); // the same keys, re-approved: still a new set
    expect((await program.account.config.fetch(at.config)).attesterEpoch).toBe(before + 1);
    expect(await claimRefusal({ route: r, recipient, statement: proven.statement, piece: items[3], set, epoch: before })).toContain("StaleStatement");
    // Codex review G5, fixed: the current set records the same statement again (one record per epoch), and the claim
    // goes through on it. Before, the record's address ignored the epoch, so this was refused "already in use".
    await record(proven.statement, proven.signatures);
    expect((await program.account.recordedStatement.fetch(at.statement(hexToBytes(balanceStatementDigest(proven.statement)), before + 1))).attesterEpoch).toBe(before + 1);
    await claim({ route: r, recipient, statement: proven.statement, piece: items[3], set });
  });

  // The admin has no time lock, so that a pause is immediate (§9). Before 2026-12-04 it could also put its own keys in place
  // of the attesters in one transaction, and mint a successor of anything the route approves.
  it("removes an attester at once, and adds one only after the claim window, announced on chain", async () => {
    const keys = attesterPublicKeys;
    const list = (k: Uint8Array[]) => k.map((key) => Array.from(key));
    const config = () => program.account.config.fetch(at.config);
    const current = async () => (await config()).attesters.map((a) => new PublicKey(Uint8Array.from(a)).toBase58());
    const base58 = (k: Uint8Array[]) => k.map((key) => new PublicKey(key).toBase58());
    const set = async (k: Uint8Array[], threshold: number) => program.methods.setAttesters(list(k), threshold).accountsStrict({ admin: admin.publicKey, config: at.config }).instruction();
    const propose = async (k: Uint8Array[], threshold: number, signer = admin) =>
      program.methods.proposeAttesters(list(k), threshold).accountsStrict({ admin: signer.publicKey, config: at.config, change: at.attesterChange, systemProgram: SystemProgram.programId }).instruction();
    const cancel = async (signer = admin) => program.methods.cancelAttesterChange().accountsStrict({ admin: signer.publicKey, config: at.config, change: at.attesterChange }).instruction();
    const apply = async (rentTo = admin.publicKey) => program.methods.applyAttesters().accountsStrict({ config: at.config, admin: rentTo, change: at.attesterChange }).instruction();
    const anyone = await funded();
    const added = Keypair.generate().publicKey.toBytes();

    // What a stolen admin would want now is refused: its own keys, one of them among the others, or fewer signatures.
    for (const [k, threshold] of [[[added], 1], [[...keys, added], THRESHOLD], [keys, THRESHOLD - 1]] as const) {
      expect(await refusal([await set([...k], threshold)], [admin])).toContain("AttesterChangeMustWait");
    }

    // Proposed, it is on chain for everyone to read, and changes nothing yet.
    expect(await refusal([await propose([...keys, added], THRESHOLD, anyone)], [anyone])).toContain("NotAdmin");
    expect(await pendingAttesterChange(program)).toBeNull();
    await sendTx([await propose([...keys, added], THRESHOLD)], [admin]);
    const notice = (await pendingAttesterChange(program))!;
    expect(notice.attesters.map((a) => a.toBase58())).toEqual(base58([...keys, added]));
    expect(Math.abs(notice.effectiveAt - (await solanaClock(connection)) - CLAIM_WINDOW_SECONDS)).toBeLessThanOrEqual(3);
    expect(await current()).toEqual(base58(keys));
    expect(await refusal([await apply()], [anyone])).toContain("AttesterChangeMustWait");
    // It cannot be replaced by another without starting the wait again, and only the admin withdraws it.
    expect(await refusal([await propose([added], 1)], [admin])).toContain("already in use");
    expect(await refusal([await cancel(anyone)], [anyone])).toContain("NotAdmin");

    // A key removed while it waits does not come back with it.
    await sendTx([await set(keys.slice(0, 2), THRESHOLD)], [admin]);
    expect(await current()).toEqual(base58(keys.slice(0, 2)));
    expect(await pendingAttesterChange(program)).toBeNull();
    await untilSolanaClock(notice.effectiveAt);
    expect(await refusal([await apply()], [anyone])).toContain("AttesterChangeOutdated");
    await sendTx([await cancel()], [admin]);

    // Proposed again, waited out, applied by anyone; the rent goes to the admin and nobody else.
    await sendTx([await propose(keys, THRESHOLD)], [admin]);
    await untilSolanaClock((await pendingAttesterChange(program))!.effectiveAt);
    expect(await refusal([await apply(anyone.publicKey)], [anyone])).toContain("NotAdmin");
    const epoch = (await config()).attesterEpoch;
    await sendTx([await apply()], [anyone]);
    expect(await current()).toEqual(base58(keys));
    expect((await config()).attesterEpoch).toBe(epoch + 1);
    expect(await connection.getAccountInfo(at.attesterChange)).toBeNull();
  });

  it("closes, keeps every registered migration claimable, and is sealed only when all are settled (G3, re-review R1)", async () => {
    const pendingCount = async () => (await program.account.route.fetch(r.route)).pending.toNumber();
    const before = await pendingCount();
    // Registered and retired before the close: one is claimed during the window, one is left unclaimed.
    const claimer = wallet();
    await reserve({ route: r, recipient: claimer, tokenId: 32n, piece: items[2], set });
    const proven = await attest(r, await retire721(r, 32n, claimer), 32n);
    const absent = wallet();
    await reserve({ route: r, recipient: absent, tokenId: 34n, piece: items[4], set });
    const absentProof = await attest(r, await retire721(r, 34n, absent), 34n);
    // Registered and never retired.
    const abandoned = wallet();
    await reserve({ route: r, recipient: abandoned, tokenId: 35n, piece: items[5], set });
    expect(await pendingCount()).toBe(before + 3);

    // The creator cannot strand any of them through Core: the route holds the collection.
    const collection = umiKey(r.collection.publicKey.toBase58());
    const creatorUmi = createUmi(process.env.GATEWAY_TEST_SOLANA_RPC!, "confirmed").use(mplCore()).use(signerIdentity(createSignerFromKeypair(umi, fromWeb3JsKeypair(r.collectionAuthority))));
    await expect(updateCollection(creatorUmi, { collection, newUpdateAuthority: SEALED_AUTHORITY }).sendAndConfirm(creatorUmi)).rejects.toThrow();

    // Only the creator's wallet closes the route, once; nothing new is registered afterwards.
    const stranger = await funded();
    expect(await refusal([await closeRouteIx(r, stranger.publicKey)], [stranger])).toContain("NotCollectionAuthority");
    const sealer = await funded();
    expect(await refusal([await sealRouteIx(r, sealer.publicKey)], [sealer])).toContain("RouteNotClosed");
    await sendTx([await closeRouteIx(r, r.collectionAuthority.publicKey)], [r.collectionAuthority]);
    expect(await refusal([await closeRouteIx(r, r.collectionAuthority.publicKey)], [r.collectionAuthority])).toContain("RouteAlreadyClosed");
    expect(await reserveRefusal({ route: r, recipient: wallet(), tokenId: 30n, piece: items[0], set })).toContain("RouteClosed");
    expect(await refusal([await sealRouteIx(r, sealer.publicKey)], [sealer])).toContain("ClaimWindowOpen");

    // A pause cannot eat the window: no seal while paused, and the window restarts at the resume.
    await pause(true);
    await new Promise((resolve) => setTimeout(resolve, (CLAIM_WINDOW_SECONDS + 1) * 1000));
    expect(await refusal([await sealRouteIx(r, sealer.publicKey)], [sealer])).toContain("RoutePaused");
    await pause(false);
    expect(await refusal([await sealRouteIx(r, sealer.publicKey)], [sealer])).toContain("ClaimWindowOpen");

    // A registered migration is claimed during the window (an ERC-721 settles when its one copy is claimed).
    await claim({ route: r, recipient: claimer, ...proven, piece: items[2], set });
    expect(await pendingCount()).toBe(before + 2);
    // A settlement must be about the state after the window.
    expect(await settleRefusal(r, absentProof.statement, absentProof.signatures)).toContain("StatementBeforeCutoff");

    // After the window the timer alone seals nothing: two registered migrations are not settled (re-review R1).
    await eventually(async () => {
      const why = await refusal([await sealRouteIx(r, sealer.publicKey)], [sealer]);
      if (!why.includes("MigrationsPending")) throw new Error(why);
    });
    // The abandoned registration: nothing ever reached its address, and the attesters say so after the window.
    const nothing = await attest(r, retirementAddress(r, abandoned, 35n), 35n);
    expect(nothing.statement.quantity).toBe(0n);
    await settle(r, nothing.statement, nothing.signatures);
    expect(await pendingCount()).toBe(before + 1);
    // The absent holder's retirement is unclaimed: it cannot be settled away.
    const stillThere = await attest(r, absentProof.statement.holder, 34n);
    expect(await settleRefusal(r, stillThere.statement, stillThere.signatures)).toContain("UnclaimedBalance");
    expect(await refusal([await sealRouteIx(r, sealer.publicKey)], [sealer])).toContain("MigrationsPending");

    // Anyone can claim for the absent holder (the successor goes only to them); then nothing is pending, and anyone seals.
    await claim({ route: r, recipient: absent, ...absentProof, piece: items[4], set });
    expect(await pendingCount()).toBe(before);
    await sendTx([await sealRouteIx(r, sealer.publicKey)], [sealer]);
    expect((await fetchCollection(umi, collection)).updateAuthority).toBe(SEALED_AUTHORITY);
    expect((await fetchAsset(umi, umiKey(at.successor(absentProof.statement.holder, 1n).toBase58()))).owner.toString()).toBe(absent.toBase58());

    // Afterwards a settled migration takes no claim, and nothing new can be registered.
    expect(await claimRefusal({ route: r, recipient: absent, ...absentProof, piece: items[4], set })).toContain("AlreadySettled");
  });
});

describe("a retirement held back past its deadline (Codex review of 1889b20, S1)", () => {
  it("is refused by the retirement router, so settling on a zero statement strands nothing", async () => {
    const r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    const item = piece(60n, "Delayed retirement");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    await reserve({ route: r, recipient, tokenId: 60n, piece: item, set });
    await send(holder, erc721, ERC721.abi, "mint", [holder.address, 60n]);
    const address = retirementAddress(r, recipient, 60n);
    // Signed while the route is open, the way the app retires: through the router, with a deadline shorter than the
    // claim window. Then held back, as Codex's evidence did, until after the window.
    const router = await deploy(ROUTER);
    const deadline = (await client.getBlock()).timestamp + BigInt(RETIRE_DEADLINE_SECONDS);
    const eth = ethereumWallet(holder);
    const tx = await eth.prepareTransactionRequest({
      to: erc721,
      data: encodeFunctionData({ abi: ERC721.abi, functionName: "safeTransferFrom", args: [holder.address, router, 60n, routerData(address, deadline)] }),
      gas: 300_000n,
    });
    const signed = await eth.signTransaction(tx);
    await sendTx([await closeRouteIx(r, r.collectionAuthority.publicKey)], [r.collectionAuthority]);
    const cutoff = (await program.account.route.fetch(r.route)).closedAt.toNumber() + CLAIM_WINDOW_SECONDS;
    let zero: Awaited<ReturnType<typeof attest>>;
    await eventually(async () => {
      zero = await attest(r, address, 60n);
      if (Number(zero.statement.blockTimestamp) < cutoff) throw new Error("Waiting for cutoff");
    });
    expect(zero!.statement.quantity).toBe(0n);

    // The held-back retirement reaches Ethereum after its deadline: the router refuses it, and the token stays home.
    const hash = await client.sendRawTransaction({ serializedTransaction: signed });
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe("reverted");
    expect(await read<Address>(erc721, ERC721.abi, "ownerOf", [60n])).toBe(holder.address);
    expect((await attest(r, address, 60n)).statement.quantity).toBe(0n);

    // So the zero statement is the truth for good: settling and sealing leave nobody without a successor.
    await settle(r, zero!.statement, zero!.signatures);
    expect((await program.account.route.fetch(r.route)).pending.toNumber()).toBe(0);
    const sealer = await funded();
    await eventually(async () => sendTx([await sealRouteIx(r, sealer.publicKey)], [sealer]));
  });

  it("settles only after the window restarted by a resume, and never while paused (S2)", async () => {
    const r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    const item = piece(61n, "Paused settlement");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    await reserve({ route: r, recipient, tokenId: 61n, piece: item, set });
    const pauseIx = async (paused: boolean) => program.methods.setRoutePaused(paused).accountsStrict({ admin: admin.publicKey, config: at.config, route: r.route }).instruction();
    await sendTx([await closeRouteIx(r, r.collectionAuthority.publicKey)], [r.collectionAuthority]);
    const closedAt = (await program.account.route.fetch(r.route)).closedAt.toNumber();
    // Past the first window, but paused: nothing settles.
    let zero: Awaited<ReturnType<typeof attest>>;
    await eventually(async () => {
      zero = await attest(r, retirementAddress(r, recipient, 61n), 61n);
      if (Number(zero.statement.blockTimestamp) < closedAt + CLAIM_WINDOW_SECONDS) throw new Error("Waiting for the first window");
    });
    await sendTx([await pauseIx(true)], [admin]);
    expect(await settleRefusal(r, zero!.statement, zero!.signatures)).toContain("RoutePaused");
    // Resumed: the window restarts, and a statement from before its new end does not settle.
    await sendTx([await pauseIx(false)], [admin]);
    expect(await settleRefusal(r, zero!.statement, zero!.signatures)).toContain("StatementBeforeCutoff");
    const resumedAt = (await program.account.route.fetch(r.route)).resumedAt.toNumber();
    let later: Awaited<ReturnType<typeof attest>>;
    await eventually(async () => {
      later = await attest(r, retirementAddress(r, recipient, 61n), 61n);
      if (Number(later.statement.blockTimestamp) < resumedAt + CLAIM_WINDOW_SECONDS) throw new Error("Waiting for the restarted window");
    }, 30_000);
    await settle(r, later!.statement, later!.signatures);
    expect((await program.account.route.fetch(r.route)).pending.toNumber()).toBe(0);
  });
});

describe("a statement's time against Solana's clock (Grok's audit of 14fd3f1)", () => {
  const solanaNow = () => solanaClock(connection);
  /** The same statement about another moment, signed by the attesters: what they signed then, or should never sign. */
  const timed = (statement: BalanceStatement, blockTimestamp: number) => {
    const moved = { ...statement, blockTimestamp: BigInt(blockTimestamp) };
    return { statement: moved, signatures: [0, 2].map((i) => signStatement(moved, attesterKeys[i])) };
  };

  it("M-1: a recorded statement dies, so an original moved out of its retirement address later cannot be claimed on it", async () => {
    const r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    const item = piece(70n, "Moved out");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    const retirement = await retire721(r, 70n, recipient);
    const proven = await attest(r, retirement, 70n);
    const old = timed(proven.statement, (await solanaNow()) - MAX_STATEMENT_AGE_SECONDS - 60);
    await record(old.statement, old.signatures);

    // Only a privileged party could do this on a reviewed contract. The attesters sign nothing about it any more...
    await anvil.impersonateAccount({ address: retirement });
    await anvil.setBalance({ address: retirement, value: 10n ** 18n });
    const hash = await anvil.sendUnsignedTransaction({ from: retirement, to: erc721, data: encodeFunctionData({ abi: ERC721.abi, functionName: "transferFrom", args: [retirement, holder.address, 70n] }) });
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe("success");
    await expect(attest(r, retirement, 70n)).rejects.toThrow("The outflow rule");
    // ...and what they signed before has expired. Recording it again does not renew it: its time is what they signed.
    expect(await claimRefusal({ route: r, recipient, ...old, piece: item, set })).toContain("StatementExpired");
  });

  it("M-1: an honest holder who comes back late claims on a new statement", async () => {
    const r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    const item = piece(71n, "Late");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    const proven = await attest(r, await retire721(r, 71n, recipient), 71n);
    const now = await solanaNow();
    expect(await claimRefusal({ route: r, recipient, ...timed(proven.statement, now - MAX_STATEMENT_AGE_SECONDS - 60), piece: item, set })).toContain("StatementExpired");
    // A block Solana's clock has not reached would stretch that age, so it is refused too.
    expect(await claimRefusal({ route: r, recipient, ...timed(proven.statement, now + 3600), piece: item, set })).toContain("StatementFromFuture");
    await claim({ route: r, recipient, ...timed(proven.statement, now - MAX_STATEMENT_AGE_SECONDS + 600), piece: item, set });
  });

  it("M-2: nothing settles on a block Solana's clock has not reached, so the claim window cannot be skipped", async () => {
    const r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    const item = piece(72n, "Settled early");
    const set = await addMetadataSet(r, [item]);
    const recipient = wallet();
    await reserve({ route: r, recipient, tokenId: 72n, piece: item, set });
    const nothing = await attest(r, retirementAddress(r, recipient, 72n), 72n);
    await sendTx([await closeRouteIx(r, r.collectionAuthority.publicKey)], [r.collectionAuthority]);
    const early = timed(nothing.statement, (await solanaNow()) + 86_400);
    expect(await settleRefusal(r, early.statement, early.signatures)).toContain("StatementFromFuture");
    expect((await program.account.route.fetch(r.route)).pending.toNumber()).toBe(1);
  });
});

describe("registering a migration before its retirement (re-review R1, R2)", () => {
  let r: Route;
  const fits = piece(40n, "é".repeat(32)); // 64 bytes in UTF-8: the limit
  const tooLongAscii = { ...piece(41n, "Long"), name: "x".repeat(65) };
  const tooLongBytes = { ...piece(42n, "Wide"), name: "é".repeat(33) }; // 33 characters, 66 bytes
  const tooLongUri = { ...piece(43n, "Far"), uri: `https://arweave.net/${"u".repeat(181)}` }; // 201 bytes
  let set: Awaited<ReturnType<typeof addMetadataSet>>;

  beforeAll(async () => {
    r = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
    // A metadata set is a root over leaves: approving one cannot check what is inside it. Registration does.
    set = await addMetadataSet(r, [fits, tooLongAscii, tooLongBytes, tooLongUri]);
  });

  it("refuses metadata a claim could not take, counted in UTF-8 bytes as the claim counts them", async () => {
    expect(await reserveRefusal({ route: r, recipient: wallet(), tokenId: 41n, piece: tooLongAscii, set })).toContain("TooLong");
    expect(await reserveRefusal({ route: r, recipient: wallet(), tokenId: 42n, piece: tooLongBytes, set })).toContain("TooLong");
    expect(await reserveRefusal({ route: r, recipient: wallet(), tokenId: 43n, piece: tooLongUri, set })).toContain("TooLong");
    const recipient = wallet();
    await reserve({ route: r, recipient, tokenId: 40n, piece: fits, set });
    await claim({ route: r, recipient, ...(await attest(r, await retire721(r, 40n, recipient), 40n)), piece: fits, set });
  });

  it("refuses metadata each within its limit but together too large for a claim's transaction", async () => {
    const large = { ...piece(45n, "Large"), name: "x".repeat(64), uri: `https://arweave.net/${"u".repeat(180)}` }; // 64 and 200 bytes: the limits
    const many = Array.from({ length: 2048 }, (_, i) => piece(1000n + BigInt(i), `${i}`));
    const bigSet = await addMetadataSet(r, [large, ...many]);
    expect(bigSet.proof(large)).toHaveLength(12);
    expect(await reserveRefusal({ route: r, recipient: wallet(), tokenId: 45n, piece: large, set: bigSet })).toContain("TooLong");
    // Alone in its set, the same metadata fits.
    const recipient = wallet();
    const ownSet = await addMetadataSet(r, [large]);
    await reserve({ route: r, recipient, tokenId: 45n, piece: large, set: ownSet });
    await claim({ route: r, recipient, ...(await attest(r, await retire721(r, 45n, recipient), 45n)), piece: large, set: ownSet });
  });

  it("refuses metadata the route did not approve, a second registration, and a claim with no registration", async () => {
    expect(await reserveRefusal({ route: r, recipient: wallet(), tokenId: 40n, piece: { ...fits, name: "Not approved" }, set })).toContain("MetadataNotApproved");
    const holder = wallet();
    await reserve({ route: r, recipient: holder, tokenId: 40n, piece: fits, set });
    expect(await reserveRefusal({ route: r, recipient: holder, tokenId: 40n, piece: fits, set })).toMatch(/already in use|0x0/);
    // Retired without registering: its claim has no ledger to count against.
    const unregistered = wallet();
    const proven = await attest(r, await retire721(r, 44n, unregistered), 44n);
    await record(proven.statement, proven.signatures);
    const t = await claimTransaction({ route: r, recipient: unregistered, statement: proven.statement, piece: piece(44n, "Unapproved"), set });
    expect(await refusal(t.instructions, t.signers)).toMatch(/AccountNotInitialized|3012/);
  });
});

