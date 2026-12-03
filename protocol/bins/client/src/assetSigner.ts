// Spec §4.1: every Core asset has an asset signer, Core's PDA ["mpl-core-execute", asset], which can
// hold SOL, tokens and other Core assets. Bins does not look at it, and once the asset is burned
// nothing can move what it holds. So before a Core intake the client moves all of it to the owner,
// through Core's ExecuteV1, in the same transaction as the intake where it fits.

import {
  collectionAddress,
  execute,
  fetchAsset,
  fetchAssetsByOwner,
  fetchCollection,
  mplCore,
  transfer,
} from "@metaplex-foundation/mpl-core";
import { Buffer } from "buffer";
import { createNoopSigner, publicKey as umiPublicKey, type TransactionBuilder, type Umi } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { fromWeb3JsInstruction, toWeb3JsInstruction } from "@metaplex-foundation/umi-web3js-adapters";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  type Connection,
  PublicKey,
  SystemProgram,
  type TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

export interface SignerToken {
  account: PublicKey;
  mint: PublicKey;
  programId: PublicKey;
  amount: bigint;
  decimals: number;
  frozen: boolean;
}

export interface AssetSignerHoldings {
  signer: PublicKey;
  /** SOL in the signer, if it is a plain system account. */
  lamports: number;
  /** Token accounts the signer owns, under SPL Token and Token-2022. */
  tokens: SignerToken[];
  /** Core assets the signer owns. */
  coreAssets: PublicKey[];
}

const umiFor = (connection: Connection): Umi => createUmi(connection.rpcEndpoint, "confirmed").use(mplCore());

const MPL_CORE_PROGRAM_ID = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");

export function assetSignerAddress(asset: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("mpl-core-execute"), asset.toBuffer()], MPL_CORE_PROGRAM_ID)[0];
}

/**
 * Everything `asset`'s signer holds. Listing the Core assets it owns needs getProgramAccounts on
 * the Core program; an RPC that refuses it makes this throw rather than report an empty wallet.
 */
export async function assetSignerHoldings(connection: Connection, asset: PublicKey): Promise<AssetSignerHoldings> {
  const umi = umiFor(connection);
  const signer = assetSignerAddress(asset);
  const info = await connection.getAccountInfo(signer, "confirmed");
  const lamports = info && info.owner.equals(SystemProgram.programId) ? info.lamports : 0;

  const tokens: SignerToken[] = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const { value } = await connection.getParsedTokenAccountsByOwner(signer, { programId }, "confirmed");
    for (const { pubkey, account } of value) {
      const parsed = account.data.parsed.info;
      tokens.push({
        account: pubkey,
        mint: new PublicKey(parsed.mint),
        programId,
        amount: BigInt(parsed.tokenAmount.amount),
        decimals: parsed.tokenAmount.decimals,
        frozen: parsed.state === "frozen",
      });
    }
  }

  let coreAssets: PublicKey[];
  try {
    coreAssets = (await fetchAssetsByOwner(umi, umiPublicKey(signer.toBase58()), { skipDerivePlugins: true })).map(
      (a) => new PublicKey(a.publicKey),
    );
  } catch (error) {
    throw new Error(
      `Could not list the Core assets owned by ${signer.toBase58()}, the asset signer of ${asset.toBase58()} ` +
        `(getProgramAccounts on Metaplex Core): ${error}. Use an RPC that allows it; retiring without checking could strand them.`,
    );
  }
  return { signer, lamports, tokens, coreAssets };
}

/** Something in the signer that cannot be moved to the owner, and why. */
export interface LeftBehind {
  what: string;
  reason: string;
}

export interface SignerPlan {
  holdings: AssetSignerHoldings;
  /** Every move that works on its own, in order: tokens, Core assets, then SOL. */
  ixs: TransactionInstruction[];
  /** What retiring the asset would strand. */
  leftBehind: LeftBehind[];
}

/**
 * Plans moving everything `asset`'s signer holds to `owner`, who must sign: each token account's
 * balance to the owner's associated account and the emptied account closed, rent to the owner (an
 * empty account is just closed, frozen or not); each Core asset to the owner; then all the SOL.
 * Each move is simulated on its own first; one that fails (a frozen balance, such as a pNFT or
 * tokens a stranger froze there, a non-transferable token, a permanently frozen asset) is listed
 * in `leftBehind` instead.
 *
 * Not covered: SOL that reaches the signer after the plan is made, authorities the signer holds
 * (mint or freeze authorities, other assets' update authority, delegations) and compressed NFTs it
 * owns. All of those are lost when the asset burns.
 */
export async function planAssetSignerEmptying(connection: Connection, asset: PublicKey, owner: PublicKey): Promise<SignerPlan> {
  const holdings = await assetSignerHoldings(connection, asset);
  const { signer } = holdings;
  const plan: SignerPlan = { holdings, ixs: [], leftBehind: [] };
  if (holdings.lamports === 0 && holdings.tokens.length === 0 && holdings.coreAssets.length === 0) return plan;

  const umi = umiFor(connection);
  const ownerSigner = createNoopSigner(umiPublicKey(owner.toBase58()));
  const signerNoop = createNoopSigner(umiPublicKey(signer.toBase58()));
  const coreAsset = await fetchAsset(umi, umiPublicKey(asset.toBase58()), { skipDerivePlugins: true });
  const collectionKey = collectionAddress(coreAsset);
  const collection = collectionKey ? await fetchCollection(umi, collectionKey) : undefined;
  const asSigner = (instructions: TransactionBuilder | TransactionInstruction[]): TransactionInstruction[] =>
    execute(umi, {
      asset: coreAsset,
      collection,
      payer: ownerSigner,
      authority: ownerSigner,
      instructions: Array.isArray(instructions) ? instructions.map(fromWeb3JsInstruction) : instructions,
    })
      .getInstructions()
      .map(toWeb3JsInstruction);

  // Keeps a move only if it succeeds on its own.
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const tryMove = async (what: string, ixs: TransactionInstruction[]) => {
    const message = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
    const { value } = await connection.simulateTransaction(new VersionedTransaction(message), {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    });
    if (value.err) {
      const log = value.logs?.filter((l) => /rror|failed|frozen/i.test(l)).pop() ?? JSON.stringify(value.err);
      plan.leftBehind.push({ what, reason: log.replace(/^Program log: /, "") });
    } else {
      plan.ixs.push(...ixs);
    }
  };

  for (const token of holdings.tokens) {
    const what = `${token.amount} raw units of ${token.mint.toBase58()} in ${token.account.toBase58()}`;
    if (token.amount === 0n) {
      await tryMove(`empty token account ${token.account.toBase58()}`, asSigner([createCloseAccountInstruction(token.account, owner, signer, [], token.programId)]));
      continue;
    }
    if (token.frozen) {
      plan.leftBehind.push({ what, reason: "the account is frozen, so it can be neither moved nor closed" });
      continue;
    }
    const destination = getAssociatedTokenAddressSync(token.mint, owner, true, token.programId);
    await tryMove(what, [
      createAssociatedTokenAccountIdempotentInstruction(owner, destination, owner, token.mint, token.programId),
      ...asSigner([
        createTransferCheckedInstruction(token.account, token.mint, destination, signer, token.amount, token.decimals, [], token.programId),
        createCloseAccountInstruction(token.account, owner, signer, [], token.programId),
      ]),
    ]);
  }
  for (const nested of holdings.coreAssets) {
    const inner = await fetchAsset(umi, umiPublicKey(nested.toBase58()), { skipDerivePlugins: true });
    const innerCollectionKey = collectionAddress(inner);
    const innerCollection = innerCollectionKey ? await fetchCollection(umi, innerCollectionKey) : undefined;
    await tryMove(
      `Core asset ${nested.toBase58()}`,
      asSigner(
        transfer(umi, {
          asset: inner,
          collection: innerCollection,
          newOwner: umiPublicKey(owner.toBase58()),
          authority: signerNoop,
          payer: ownerSigner,
        }),
      ),
    );
  }
  // Last, because closing token accounts above sends their rent to the owner, not the signer.
  if (holdings.lamports > 0) {
    await tryMove(
      `${holdings.lamports} lamports`,
      asSigner([SystemProgram.transfer({ fromPubkey: signer, toPubkey: owner, lamports: holdings.lamports })]),
    );
  }
  return plan;
}

/**
 * The moves of `planAssetSignerEmptying`. If anything would be left behind, throws with the list
 * unless `leaveBehind` is set: retiring the asset strands those items for good, and the owner must
 * agree to that. Anyone can put an unmovable item into any asset's signer, so refusing outright
 * would let a stranger block the intake (handoff step 5k, finding 2).
 */
export async function emptyAssetSignerIxs(
  connection: Connection,
  asset: PublicKey,
  owner: PublicKey,
  options: { leaveBehind?: boolean } = {},
): Promise<TransactionInstruction[]> {
  const plan = await planAssetSignerEmptying(connection, asset, owner);
  if (plan.leftBehind.length > 0 && !options.leaveBehind) {
    const list = plan.leftBehind.map((l) => `  - ${l.what}: ${l.reason}`).join("\n");
    throw new Error(
      `Retiring ${asset.toBase58()} would strand what its asset signer holds and cannot move:\n${list}\n` +
        "Pass { leaveBehind: true } to retire it anyway.",
    );
  }
  return plan.ixs;
}
