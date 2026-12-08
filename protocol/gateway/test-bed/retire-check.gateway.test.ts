// The Gateway client's way to retire (src/migration/retire-check.ts) on the two chains, with the attesters' real services:
// `prepareRetirement` gives a transaction to sign only when everything its claim needs is in place, and `retirementStillSafe`
// says whether that still holds just before it is signed, for the very bytes to be signed. Each refusal here is of a retirement
// that would lose something: the token, its successor, or the edition's metadata link on Ethereum (Grok's audits of 7deeb9a,
// findings 1 and 2, of b7f35cf, and of 3a15c10).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils";
import { fetchAsset, mplCore } from "@metaplex-foundation/mpl-core";
import { publicKey as umiKey } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type { PrivateKeyAccount } from "viem/accounts";
import type { Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDeployment, type DeploymentRoute, type MigrationDeployment } from "@/migration/deployment";
import { claimTransactions, collectForClaim, type EvmTransactionRequest, type FlowDeps } from "@/migration/flow";
import { prepareRetirement, retirementStillSafe, settlementMargin, type PreparedRetirement, type Retirement } from "@/migration/retire-check";
import { mintCapacity, mintFirstTransaction, storefrontUri } from "@/migration/storefront-mint";
import { parseConfig, startAttester, writeKeyFile, type RunningAttester } from "../attester/service";
import { CHAIN_ID, client, creator, deploy, ERC721, finalize, holder, read, REGISTRY, RETIRE_DEADLINE_SECONDS, ROUTER, send, STOREFRONT, storefrontId, TEMPLATE_URI, wallet } from "./evm";
import {
  addMetadataSet, addSource, attesterKeys, attesterPublicKeys, CLAIM_WINDOW_SECONDS, clockMargin, closeRouteIx, connection, createRoute, ensureGateway, funded, KIND, piece, program, registrationFinalized, reserve, sendTx, THRESHOLD,
  type MetadataSet, type Piece, type Route,
} from "./gateway";

let dir: string;
let erc721: Address;
let storefront: Address;
let routes: { route: Route; set: MetadataSet; pieces: Piece[]; entry: DeploymentRoute }[];
let flow: FlowDeps;
const attesters: RunningAttester[] = [];
const edition = storefrontId(creator.address, 1n, 3n);

const changed = (ethereum: Partial<MigrationDeployment["ethereum"]>, rest: Partial<MigrationDeployment> = {}): FlowDeps => ({
  ...flow,
  deployment: { ...flow.deployment, ...rest, ethereum: { ...flow.deployment.ethereum, ...ethereum } },
});
/** The same chain, its latest block dated `seconds` later: a provider that is wrong about the time, or a clock that drifted. */
const ahead = (seconds: bigint): FlowDeps => ({
  ...flow,
  eth: {
    ...client,
    getBlock: (async (args: Parameters<typeof client.getBlock>[0]) => {
      const block = await client.getBlock(args);
      return args?.blockTag === "latest" ? { ...block, timestamp: block.timestamp + seconds } : block;
    }) as unknown as typeof client.getBlock,
  },
});
/** The same Solana, its block times `seconds` earlier: a node behind, or a clock that stepped back. */
const solanaBehind = (seconds: number): FlowDeps => ({
  ...flow,
  connection: new Proxy(connection, {
    get: (target, key) => (key === "getBlockTime" ? async (slot: number) => ((await target.getBlockTime(slot)) ?? 0) - seconds : Reflect.get(target, key, target)),
  }) as Connection,
});
/** The same Solana, its accounts answered as of a slot well before the one it gives the time of: a node behind, or another node. */
const solanaStale = (): FlowDeps => ({
  ...flow,
  connection: new Proxy(connection, {
    get: (target, key) =>
      key === "getAccountInfoAndContext"
        ? async (...args: Parameters<Connection["getAccountInfoAndContext"]>) => {
            const answer = await target.getAccountInfoAndContext(...args);
            return { ...answer, context: { ...answer.context, slot: answer.context.slot - 1_000 } };
          }
        : Reflect.get(target, key, target),
  }) as Connection,
});
const retirement = (which: number, from: PrivateKeyAccount, tokenId: bigint, recipient: PublicKey, quantity = 1n): Retirement => ({ route: routes[which].entry, from: from.address, recipient, tokenId, quantity });
async function register(which: number, tokenId: bigint, recipient: PublicKey) {
  const { route, set, pieces, entry } = routes[which];
  await reserve({ route, recipient, tokenId, piece: pieces.find((p) => p.tokenId === tokenId)!, set });
  await registrationFinalized(flow, entry, recipient, tokenId);
}
async function sign(account: PrivateKeyAccount, tx: EvmTransactionRequest) {
  const hash = await wallet(account).sendTransaction({ to: tx.to, data: tx.data, value: tx.value });
  expect((await client.waitForTransactionReceipt({ hash })).status).toBe("success");
}
function prepared(p: Awaited<ReturnType<typeof prepareRetirement>>): PreparedRetirement {
  if ("reason" in p) throw new Error(p.reason);
  return p;
}

beforeAll(async () => {
  await ensureGateway();
  const genesisHash = await connection.getGenesisHash();
  dir = mkdtempSync(join(tmpdir(), "bitkoko-retire-check-"));
  erc721 = await deploy(ERC721);
  storefront = await deploy(STOREFRONT, ["Test Storefront", "TSTORE", await deploy(REGISTRY), TEMPLATE_URI]);
  await addSource(erc721, KIND.erc721);
  await addSource(storefront, KIND.creatorEncoded);
  routes = await Promise.all(
    [
      { contract: erc721, kind: KIND.erc721, standard: "ERC-721" as const, pieces: [1n, 2n, 3n, 4n].map((id) => piece(id, `Client piece ${id}`)), name: "Client 721" },
      { contract: storefront, kind: KIND.creatorEncoded, standard: "ERC-1155" as const, pieces: [piece(edition, "Client edition")], name: "Client edition" },
    ].map(async ({ contract, kind, standard, pieces, name }) => {
      const route = await createRoute({ contract, kind, creator, withAdmin: standard === "ERC-721" });
      const set = await addMetadataSet(route, pieces);
      const approved = pieces.map((p) => ({ tokenId: p.tokenId.toString(), name: p.name, uri: p.uri, contentSha256: bytesToHex(p.content) }));
      return { route, set, pieces, entry: { route: route.route.toBase58(), collection: route.collection.publicKey.toBase58(), name, contract, standard, sets: [{ index: set.index, pieces: approved }] } };
    }),
  );
  for (const i of [0, 1, 2]) {
    writeKeyFile(join(dir, `key-${i}.json`), attesterKeys[i]);
    const config = {
      listen: { host: "127.0.0.1", port: 0 },
      keyFile: join(dir, `key-${i}.json`),
      dataDir: join(dir, `data-${i}`),
      ethereum: { chainId: CHAIN_ID.toString(), primaryRpc: process.env.GATEWAY_TEST_RPC!, secondaryRpc: process.env.GATEWAY_TEST_RPC! },
      gateway: { programId: program.programId.toBase58(), genesisHash },
      sources: routes.map((r) => ({ contract: r.entry.contract, standard: r.entry.standard })),
    };
    attesters.push(await startAttester(parseConfig(config), { log: () => {} }));
  }
  flow = {
    connection,
    eth: client,
    deployment: parseDeployment({
      version: 1,
      label: "Test bed",
      ethereum: { chainId: CHAIN_ID.toString(), name: "anvil", rpcUrls: [process.env.GATEWAY_TEST_RPC], explorer: null, finalityMinutes: 0.1, retirementRouter: await deploy(ROUTER), retireDeadlineSeconds: RETIRE_DEADLINE_SECONDS },
      solana: { cluster: "localnet", genesisHash },
      gateway: { programId: program.programId.toBase58(), attesters: attesterPublicKeys.map((k) => new PublicKey(k).toBase58()), threshold: THRESHOLD },
      attesterUrls: attesters.map((a) => a.url),
      routes: routes.map((r) => r.entry),
    }),
  };
  for (const id of [1n, 2n, 3n, 4n]) await send(holder, erc721, ERC721.abi, "mint", [holder.address, id]);
}, 300_000);

afterAll(async () => {
  await Promise.all(attesters.map((a) => a.close()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("a retirement to sign", () => {
  it("is given once the migration is registered, and its successor is claimed", async () => {
    const recipient = Keypair.generate().publicKey;
    const r = retirement(0, holder, 1n, recipient);
    expect(await prepareRetirement(flow, r)).toMatchObject({ reason: expect.stringContaining("Register this migration on Solana first") });
    await register(0, 1n, recipient);
    await clockMargin(flow);
    const p = prepared(await prepareRetirement(flow, r));
    expect(p.deadline).toBeGreaterThan((await client.getBlock()).timestamp);
    expect(await retirementStillSafe(flow, r, p)).toBeNull();
    await sign(holder, p.transaction);
    await finalize();

    const signed = await collectForClaim(flow, r.route, recipient, 1n);
    if (!signed.ok) throw new Error(signed.reason);
    const payer = await funded();
    const claim = await claimTransactions(flow, { route: r.route, recipient, payer: payer.publicKey, tokenId: 1n, statement: signed.statement, signatures: signed.signatures });
    if (claim.record) await sendTx(claim.record, [payer]);
    await sendTx(claim.claim, [payer]);
    const asset = await fetchAsset(createUmi(connection.rpcEndpoint, "confirmed").use(mplCore()), umiKey(claim.successors[0]));
    expect(asset.owner).toBe(recipient.toBase58());
  });

  it("is refused when it could land after a settlement: the clocks apart, or the deployment's deadline too long", async () => {
    const recipient = Keypair.generate().publicKey;
    await register(0, 2n, recipient);
    const r = retirement(0, holder, 2n, recipient);
    await clockMargin(flow);
    expect(await prepareRetirement(ahead(BigInt(CLAIM_WINDOW_SECONDS)), r)).toMatchObject({ reason: expect.stringContaining("too far apart") });
    // A span that leaves the margin passes a comparison of the two numbers; with Ethereum's clock a few seconds ahead it is too long.
    const close = { ...ahead(3n), deployment: changed({ retireDeadlineSeconds: CLAIM_WINDOW_SECONDS - settlementMargin(CLAIM_WINDOW_SECONDS) }).deployment };
    expect(await prepareRetirement(close, r)).toMatchObject({ reason: expect.stringContaining("before the earliest settlement") });
    expect(await prepareRetirement(changed({ retireDeadlineSeconds: CLAIM_WINDOW_SECONDS - settlementMargin(CLAIM_WINDOW_SECONDS) + 1 }), r)).toMatchObject({ reason: expect.stringContaining("a tenth of the window") });
  });

  it("is refused when its token would go to another contract, or too few attesters could sign for its claim", async () => {
    const recipient = Keypair.generate().publicKey;
    await register(0, 3n, recipient);
    const r = retirement(0, holder, 3n, recipient);
    await clockMargin(flow);
    expect(await prepareRetirement(changed({ retirementRouter: erc721 }), r)).toMatchObject({ reason: expect.stringContaining("is not the Gateway's router") });
    expect(await prepareRetirement(changed({}, { attesterUrls: [attesters[0].url] }), r)).toMatchObject({ param: "attesters", reason: expect.stringContaining("a claim needs 2") });
    expect(await prepareRetirement(flow, { ...r, quantity: 2n })).toMatchObject({ param: "quantity" });
    expect(await prepareRetirement(flow, { ...r, quantity: 0n })).toMatchObject({ param: "quantity" });
  });

  it("is refused while the Storefront could mint inside it, and keeps the edition's metadata link once nothing is left to mint", async () => {
    const recipient = Keypair.generate().publicKey;
    await register(1, edition, recipient);
    const r = retirement(1, creator, edition, recipient);
    const uri = await storefrontUri(client, storefront, edition);
    expect(await prepareRetirement(flow, r)).toMatchObject({ param: "quantity", reason: expect.stringContaining("Mint the rest of the edition") });

    await sign(creator, mintFirstTransaction(flow.deployment, r.route, creator.address, edition, await mintCapacity(client, storefront, creator.address, edition)));
    await clockMargin(flow);
    const { transaction } = prepared(await prepareRetirement(flow, r));
    await sign(creator, transaction);
    expect(await storefrontUri(client, storefront, edition)).toBe(uri);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, edition])).toBe(2n);
  });

  // Last: it closes the ERC-721 route.
  it("is not safe to sign any more once its deadline has passed, or its route is closed, or as any other bytes", async () => {
    const recipient = Keypair.generate().publicKey;
    await register(0, 4n, recipient);
    const r = retirement(0, holder, 4n, recipient);
    await clockMargin(flow);
    const p = prepared(await prepareRetirement(flow, r));
    expect(await retirementStillSafe(ahead(BigInt(RETIRE_DEADLINE_SECONDS) + 1n), r, p)).toMatchObject({ reason: expect.stringContaining("deadline has passed") });
    expect(await retirementStillSafe(solanaBehind(CLAIM_WINDOW_SECONDS), r, p)).toMatchObject({ reason: expect.stringContaining("too close to a settlement") });
    // The checks were made for these bytes and this deadline, and stand for nothing else (Grok's audit of b7f35cf, 4b).
    expect(await retirementStillSafe(flow, r, { ...p, deadline: p.deadline + 3_600n })).toMatchObject({ reason: expect.stringContaining("is not this retirement") });
    expect(await retirementStillSafe(flow, { ...r, recipient: Keypair.generate().publicKey }, p)).toMatchObject({ reason: expect.stringContaining("is not this retirement") });
    expect(await retirementStillSafe(flow, { ...r, tokenId: 3n }, p)).toMatchObject({ reason: expect.stringContaining("is not this retirement") });
    // The route as of a slot before the clock's could be open still when it is closed (Grok's audit of 3a15c10, 1).
    expect(await retirementStillSafe(solanaStale(), r, p)).toMatchObject({ reason: expect.stringContaining("only from a slot before the one its clock was read at") });

    const { route } = routes[0];
    await sendTx([await closeRouteIx(route, route.collectionAuthority.publicKey)], [route.collectionAuthority]);
    // A connection left at web3.js's default reads finalized accounts, some seconds behind the confirmed clock: the close is
    // seen all the same, since the route is read at the clock's commitment.
    expect(await retirementStillSafe({ ...flow, connection: new Connection(connection.rpcEndpoint) }, r, p)).toMatchObject({ reason: expect.stringContaining("was closed by its creator") });
    expect((await program.account.route.fetch(route.route)).closedAt.toNumber()).toBeGreaterThan(0);
    expect(await retirementStillSafe(flow, r, p)).toMatchObject({ reason: expect.stringContaining("was closed by its creator") });
  });
});
