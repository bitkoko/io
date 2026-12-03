// Test "junk" for the seed and setup scripts: a Metaplex Core asset, a Token Metadata NFT or pNFT,
// and an SPL token mint with a balance, all created by the admin and handed to an owner.
// Used by ui-seed.ts (local validator) and devnet-offers.ts (devnet).

import { create, createCollection, mplCore, updateCollection } from "@metaplex-foundation/mpl-core";
import { createNft, createProgrammableNft, mplTokenMetadata } from "@metaplex-foundation/mpl-token-metadata";
import { createSignerFromKeypair, keypairIdentity, percentAmount, publicKey as umiPublicKey } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { fromWeb3JsKeypair, toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  getMinimumBalanceForRentExemptMint,
} from "@solana/spl-token";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { sendIxs } from "../src/bins.js";

/**
 * Metadata URIs for the generated test art (scripts/test-art.ts): `<base>/test-art/01.json`, then 02,
 * and so on up to `pieces`, then round again, so each asset gets a different picture.
 */
export function testArtUris(baseUrl: string, pieces = 24): () => string {
  let next = 0;
  return () => `${baseUrl.replace(/\/$/, "")}/test-art/${String((next++ % pieces) + 1).padStart(2, "0")}.json`;
}

/** The art URIs for a script: the generated test art under BINS_ART_BASE_URL, or a placeholder that resolves nowhere. */
export function artUrisFromEnv(): (name: string) => string {
  const base = process.env.BINS_ART_BASE_URL;
  if (!base) return (name) => `https://example.invalid/${name}.json`;
  const next = testArtUris(base);
  return () => next();
}

/** GATEWAY-SPEC §8: sha256("bitkoko/sealed-authority/v1") read as a key; off the curve, so nobody can sign as it. */
const SEALED_AUTHORITY = umiPublicKey("6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr");

export interface JunkMaker {
  /** A Core asset owned by `owner`. */
  coreAsset(owner: PublicKey, name: string): Promise<PublicKey>;
  /**
   * A Core asset owned by `owner` in a collection of its own, the shape Bins takes under the migrated-artwork
   * profile: locked traits and a locked name and link on the piece, royalties with no rule set on the collection,
   * and the collection handed to the sealed authority, so nobody can change it.
   */
  sealedCoreAsset(owner: PublicKey, name: string): Promise<PublicKey>;
  /** A one-of-one Token Metadata NFT or pNFT, minted straight to `owner`. */
  metadataNft(owner: PublicKey, name: string, programmable: boolean): Promise<PublicKey>;
  /** A fresh SPL mint with `rawAmount` units in `owner`'s associated account; the admin keeps the mint authority. */
  splTokens(owner: PublicKey, rawAmount: bigint, decimals?: number): Promise<PublicKey>;
}

/** `log(label, signature)` is told about every transaction sent. */
export function junkMaker(
  rpcUrl: string,
  connection: Connection,
  admin: Keypair,
  log: (label: string, signature: string) => void,
  uriFor: (name: string) => string = (name) => `https://example.invalid/${name}.json`,
): JunkMaker {
  const umi = createUmi(rpcUrl).use(mplCore()).use(mplTokenMetadata()).use(keypairIdentity(fromWeb3JsKeypair(admin)));
  return {
    async coreAsset(owner, name) {
      const asset = Keypair.generate();
      const ixs = create(umi, {
        asset: createSignerFromKeypair(umi, fromWeb3JsKeypair(asset)),
        payer: createSignerFromKeypair(umi, fromWeb3JsKeypair(admin)),
        name,
        uri: uriFor(name),
        owner: umiPublicKey(owner.toBase58()),
      })
        .getInstructions()
        .map(toWeb3JsInstruction);
      log(`create ${name}`, await sendIxs(connection, ixs, [admin, asset]));
      return asset.publicKey;
    },

    async sealedCoreAsset(owner, name) {
      const [collection, asset] = [Keypair.generate(), Keypair.generate()];
      const none = { type: "None" as const };
      const makeCollection = createCollection(umi, {
        collection: createSignerFromKeypair(umi, fromWeb3JsKeypair(collection)),
        name: `${name} collection`,
        uri: uriFor(`${name} collection`),
        plugins: [{ type: "Royalties", basisPoints: 500, creators: [{ address: umi.identity.publicKey, percentage: 100 }], ruleSet: { type: "None" }, authority: none }],
      })
        .getInstructions()
        .map(toWeb3JsInstruction);
      log(`create ${name}'s collection`, await sendIxs(connection, makeCollection, [admin, collection]));
      const makeAsset = create(umi, {
        asset: createSignerFromKeypair(umi, fromWeb3JsKeypair(asset)),
        collection: { publicKey: umiPublicKey(collection.publicKey.toBase58()) },
        name,
        uri: uriFor(name),
        owner: umiPublicKey(owner.toBase58()),
        plugins: [
          { type: "Attributes", attributeList: [{ key: "Seeded", value: "local" }], authority: none },
          { type: "ImmutableMetadata", authority: none },
        ],
      })
        .getInstructions()
        .map(toWeb3JsInstruction);
      log(`create ${name}`, await sendIxs(connection, makeAsset, [admin, asset]));
      const seal = updateCollection(umi, { collection: umiPublicKey(collection.publicKey.toBase58()), newUpdateAuthority: SEALED_AUTHORITY })
        .getInstructions()
        .map(toWeb3JsInstruction);
      log(`seal ${name}'s collection`, await sendIxs(connection, seal, [admin]));
      return asset.publicKey;
    },

    async metadataNft(owner, name, programmable) {
      const mint = Keypair.generate();
      const input = {
        mint: createSignerFromKeypair(umi, fromWeb3JsKeypair(mint)),
        name,
        uri: uriFor(name),
        sellerFeeBasisPoints: percentAmount(0, 2),
        tokenOwner: umiPublicKey(owner.toBase58()),
      };
      const builder = programmable ? createProgrammableNft(umi, input) : createNft(umi, input);
      log(`create ${name}`, await sendIxs(connection, builder.getInstructions().map(toWeb3JsInstruction), [admin, mint]));
      return mint.publicKey;
    },

    async splTokens(owner, rawAmount, decimals = 6) {
      const mint = Keypair.generate();
      const account = getAssociatedTokenAddressSync(mint.publicKey, owner);
      const ixs = [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: mint.publicKey,
          lamports: await getMinimumBalanceForRentExemptMint(connection),
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(mint.publicKey, decimals, admin.publicKey, null),
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, account, owner, mint.publicKey),
        createMintToInstruction(mint.publicKey, account, admin.publicKey, rawAmount),
      ];
      log("create dead tokens", await sendIxs(connection, ixs, [admin, mint]));
      return mint.publicKey;
    },
  };
}
