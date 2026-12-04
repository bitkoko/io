// The Gateway specification's claims (docs/GATEWAY-SPEC.md) checked against a real EVM: a local anvil running a
// plain ERC-721, a plain ERC-1155, and the OpenSea Shared Storefront compiled from its verified source (its runtime
// bytecode is identical to mainnet's, metadata hash aside). Run with: npm run test:gateway
import { ed25519 } from "@noble/curves/ed25519";
import { stringToHex, type Address, type Hex, type PublicClient } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readBalanceStatement, releases, settles, signStatement, verifyStatement, type AttesterClient } from "@/migration/attester";
import { retirementAddressV2, type Destination, type SourceToken } from "@/migration/gateway-encoding";
import { decodeStorefrontId } from "@/migration/shared-storefront";
import { anvil, client, creator, deploy, deployer, ERC1155, ERC721, finalize, holder, outsider, read, REGISTRY, second, send, STOREFRONT, TEMPLATE_URI } from "./evm";

// A destination like a Gateway deployment's, and three attesters, two of whom must sign.
const destination: Destination = { genesisHash: new Uint8Array(32).fill(7), gatewayProgram: new Uint8Array(32).fill(9) };
const recipient = (n: number) => new Uint8Array(32).fill(n);
const route = new Uint8Array(32).fill(0x21);
const attesterKeys = [ed25519.utils.randomPrivateKey(), ed25519.utils.randomPrivateKey(), ed25519.utils.randomPrivateKey()];
const attesters = attesterKeys.map((k) => ed25519.getPublicKey(k));

let erc721: Address;
let erc1155: Address;
let storefront: Address;

beforeAll(async () => {
  const registry = await deploy(REGISTRY);
  [erc721, erc1155, storefront] = [await deploy(ERC721), await deploy(ERC1155), await deploy(STOREFRONT, ["Test Storefront", "TSTORE", registry, TEMPLATE_URI])];
});

describe("retiring by transfer to a v2 retirement address", () => {
  it("ERC-721: holds nothing before, one after; two of three attesters sign; the Gateway's check accepts", async () => {
    await send(holder, erc721, ERC721.abi, "mint", [holder.address, 7n]);
    const source: SourceToken = { chainId: 31337n, contract: erc721, standard: "ERC-721", tokenId: 7n };
    const retirement = retirementAddressV2(destination, { kind: "migrate", target: route }, recipient(1), source);
    await finalize();
    const before = await readBalanceStatement(client, second, { source, holder: retirement });
    expect(before).toMatchObject({ ok: true, statement: { quantity: 0n } });

    await send(holder, erc721, ERC721.abi, "safeTransferFrom", [holder.address, retirement, 7n]);
    await finalize();
    const after = await readBalanceStatement(client, second, { source, holder: retirement });
    if (!after.ok) throw new Error(after.reason);
    expect(after.statement.quantity).toBe(1n);
    expect(await read<Address>(erc721, ERC721.abi, "ownerOf", [7n])).toBe(retirement);

    const signatures = [signStatement(after.statement, attesterKeys[0]), signStatement(after.statement, attesterKeys[2])];
    expect(verifyStatement(after.statement, signatures, attesters, 2)).toEqual({ ok: true, valid: 2 });
  });

  it("ERC-1155: single and batch transfers add up, and the balance only grows", async () => {
    await send(holder, erc1155, ERC1155.abi, "mint", [holder.address, 5n, 10n]);
    await send(holder, erc1155, ERC1155.abi, "mint", [holder.address, 6n, 10n]);
    const source: SourceToken = { chainId: 31337n, contract: erc1155, standard: "ERC-1155", tokenId: 5n };
    const retirement = retirementAddressV2(destination, { kind: "migrate", target: route }, recipient(2), source);
    await send(holder, erc1155, ERC1155.abi, "safeTransferFrom", [holder.address, retirement, 5n, 2n, "0x"]);
    await finalize();
    const first = await readBalanceStatement(client, second, { source, holder: retirement });
    await send(holder, erc1155, ERC1155.abi, "safeBatchTransferFrom", [holder.address, retirement, [6n, 5n], [4n, 1n], "0x"]);
    await finalize();
    const later = await readBalanceStatement(client, second, { source, holder: retirement });
    expect(first.ok && first.statement.quantity).toBe(2n);
    expect(later.ok && later.statement.quantity).toBe(3n);
  });
});

describe("the Shared Storefront, compiled from its verified source", () => {
  const storefrontId = (index: bigint) => (BigInt(creator.address) << 96n) | (index << 40n) | 1n;

  it("a creator's unminted item is minted for the first time straight into its retirement address, with its URI unchanged", async () => {
    const id = storefrontId(1n);
    expect(decodeStorefrontId(id)).toMatchObject({ index: 1n, maxSupply: 1n });
    const source: SourceToken = { chainId: 31337n, contract: storefront, standard: "ERC-1155", tokenId: id };
    const retirement = retirementAddressV2(destination, { kind: "migrate", target: route }, recipient(3), source);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "totalSupply", [id])).toBe(0n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, id])).toBe(1n); // the unminted copy

    const receipt = await send(creator, storefront, STOREFRONT.abi, "safeTransferFrom", [creator.address, retirement, id, 1n, "0x"]);
    await finalize();
    expect(await read<bigint>(storefront, STOREFRONT.abi, "totalSupply", [id])).toBe(1n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [retirement, id])).toBe(1n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, id])).toBe(0n);
    expect(await read<string>(storefront, STOREFRONT.abi, "uri", [id])).toBe(TEMPLATE_URI);
    // The mint's event names the creator as sender, as on mainnet.
    expect(receipt.logs[0].topics[2]?.toLowerCase()).toBe(`0x000000000000000000000000${creator.address.slice(2).toLowerCase()}`);
    // Nobody is an approved operator for a retirement address while no shared proxy exists.
    expect(await read<boolean>(storefront, STOREFRONT.abi, "isApprovedForAll", [retirement, outsider.address])).toBe(false);

    const statement = await readBalanceStatement(client, second, { source, holder: retirement });
    expect(statement).toMatchObject({ ok: true, statement: { quantity: 1n } });
  });

  it("non-empty transfer data on a lazy mint overwrites the token's URI: why the app sends empty data", async () => {
    const id = storefrontId(2n);
    const retirement = retirementAddressV2(destination, { kind: "migrate", target: route }, recipient(4), { chainId: 31337n, contract: storefront, standard: "ERC-1155", tokenId: id });
    await send(creator, storefront, STOREFRONT.abi, "safeTransferFrom", [creator.address, retirement, id, 1n, stringToHex("ipfs://overwritten")]);
    expect(await read<string>(storefront, STOREFRONT.abi, "uri", [id])).toBe("ipfs://overwritten");
  });

  it("its owner's power is real: a shared proxy moves a token out of a retirement address, and the outflow rule refuses to sign", async () => {
    const id = storefrontId(3n);
    const source: SourceToken = { chainId: 31337n, contract: storefront, standard: "ERC-1155", tokenId: id };
    const retirement = retirementAddressV2(destination, { kind: "migrate", target: route }, recipient(5), source);
    await send(creator, storefront, STOREFRONT.abi, "safeTransferFrom", [creator.address, retirement, id, 1n, "0x"]);
    await finalize();
    expect((await readBalanceStatement(client, second, { source, holder: retirement })).ok).toBe(true);

    // The owner (OpenSea's Safe, on mainnet) makes an address a shared proxy: it is now approved for every holder.
    await send(deployer, storefront, STOREFRONT.abi, "addSharedProxyAddress", [outsider.address]);
    expect(await read<boolean>(storefront, STOREFRONT.abi, "isApprovedForAll", [retirement, outsider.address])).toBe(true);
    await send(outsider, storefront, STOREFRONT.abi, "safeTransferFrom", [retirement, outsider.address, id, 1n, "0x"]);
    await finalize();
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [retirement, id])).toBe(0n);

    const after = await readBalanceStatement(client, second, { source, holder: retirement });
    expect(after).toMatchObject({ ok: false, incident: true });
    // Even a statement about a block before the move is refused: the rule looks up to the finalized block now.
    const earlier = await readBalanceStatement(client, second, { source, holder: retirement, block: (await client.getBlockNumber({ cacheTime: 0 })) - 6n });
    expect(earlier).toMatchObject({ ok: false, incident: true });
    await send(deployer, storefront, STOREFRONT.abi, "removeSharedProxyAddress", [outsider.address]);
  });
});

describe("deadline statements for rewards: settle or release, never both", () => {
  // This test moves anvil's clock ahead; the other files share the chain and compare it with Solana's.
  let before: Hex;
  beforeAll(async () => void (before = await anvil.snapshot()));
  afterAll(async () => void (await anvil.revert({ id: before })));

  it("an offer met before the deadline settles and cannot be released; one met only after it releases and cannot settle", async () => {
    const offer = { amount: 2n };
    await send(holder, erc1155, ERC1155.abi, "mint", [holder.address, 9n, 10n]);
    const source: SourceToken = { chainId: 31337n, contract: erc1155, standard: "ERC-1155", tokenId: 9n };
    const onTime = retirementAddressV2(destination, { kind: "reward", target: new Uint8Array(32).fill(0x31) }, recipient(6), source);
    const late = retirementAddressV2(destination, { kind: "reward", target: new Uint8Array(32).fill(0x32) }, recipient(7), source);

    const now = (await client.getBlock({ blockTag: "latest" })).timestamp;
    const deadline = now + 1_000n;
    await anvil.setNextBlockTimestamp({ timestamp: now + 100n });
    const onTimeReceipt = await send(holder, erc1155, ERC1155.abi, "safeTransferFrom", [holder.address, onTime, 9n, 2n, "0x"]);
    await anvil.setNextBlockTimestamp({ timestamp: now + 200n });
    await send(holder, erc1155, ERC1155.abi, "safeTransferFrom", [holder.address, late, 9n, 1n, "0x"]);
    await anvil.setNextBlockTimestamp({ timestamp: deadline + 50n });
    await send(holder, erc1155, ERC1155.abi, "safeTransferFrom", [holder.address, late, 9n, 1n, "0x"]);

    // Until the block after the deadline is final, the last block before it is not known for good.
    const early = await readBalanceStatement(client, second, { source, holder: late, deadline });
    expect(early).toMatchObject({ ok: false });
    await anvil.mine({ blocks: 3 }); // final, without waiting for Solana's clock: this chain's is ahead on purpose

    const settleOnTime = await readBalanceStatement(client, second, { source, holder: onTime, block: onTimeReceipt.blockNumber });
    const atDeadlineOnTime = await readBalanceStatement(client, second, { source, holder: onTime, deadline });
    const atDeadlineLate = await readBalanceStatement(client, second, { source, holder: late, deadline });
    const nowLate = await readBalanceStatement(client, second, { source, holder: late });
    if (!settleOnTime.ok || !atDeadlineOnTime.ok || !atDeadlineLate.ok || !nowLate.ok) throw new Error("a statement was refused");

    expect(settles(settleOnTime.statement, offer.amount, deadline)).toBe(true);
    expect(releases(atDeadlineOnTime.statement, offer.amount, deadline)).toBe(false);
    expect(atDeadlineLate.statement).toMatchObject({ quantity: 1n });
    expect(atDeadlineLate.statement.blockTimestamp <= deadline && atDeadlineLate.statement.nextBlockTimestamp > deadline).toBe(true);
    expect(releases(atDeadlineLate.statement, offer.amount, deadline)).toBe(true);
    expect(settles(atDeadlineLate.statement, offer.amount, deadline)).toBe(false);
    // A statement about an earlier block, not the last one before the deadline, never releases: the holder may still
    // have sent in time after it.
    const beforeAnything = await readBalanceStatement(client, second, { source, holder: late, block: onTimeReceipt.blockNumber });
    if (!beforeAnything.ok) throw new Error(beforeAnything.reason);
    expect(beforeAnything.statement).toMatchObject({ quantity: 0n, nextBlockTimestamp: 0n });
    expect(releases(beforeAnything.statement, offer.amount, deadline)).toBe(false);
    // The late one holds enough now, but in a block after the deadline: still no settlement.
    expect(nowLate.statement.quantity).toBe(2n);
    expect(settles(nowLate.statement, offer.amount, deadline)).toBe(false);
  });
});

describe("what attesters refuse, and what the Gateway's check refuses", () => {
  it("signs nothing when the two providers disagree about the block", async () => {
    const source: SourceToken = { chainId: 31337n, contract: erc721, standard: "ERC-721", tokenId: 7n };
    const lying = { ...second, getBlock: async (args: Parameters<PublicClient["getBlock"]>[0]) => ({ ...(await second.getBlock(args)), hash: `0x${"ee".repeat(32)}` }) } as unknown as AttesterClient;
    const result = await readBalanceStatement(client, lying, { source, holder: outsider.address });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.reason).toContain("disagree");
  });

  it("refuses a block that is not final", async () => {
    const source: SourceToken = { chainId: 31337n, contract: erc721, standard: "ERC-721", tokenId: 7n };
    // viem caches getBlockNumber for a few seconds; the head must be read fresh.
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const result = await readBalanceStatement(client, second, { source, holder: outsider.address, block: head });
    expect(!result.ok && result.reason).toContain("not final");
  });

  it("counts only distinct attesters in the set, over this exact statement", async () => {
    const source: SourceToken = { chainId: 31337n, contract: erc721, standard: "ERC-721", tokenId: 7n };
    const result = await readBalanceStatement(client, second, { source, holder: outsider.address });
    if (!result.ok) throw new Error(result.reason);
    const s = result.statement;
    const stranger = ed25519.utils.randomPrivateKey();
    expect(verifyStatement(s, [signStatement(s, attesterKeys[0]), signStatement(s, attesterKeys[0])], attesters, 2).ok).toBe(false);
    expect(verifyStatement(s, [signStatement(s, attesterKeys[0]), signStatement(s, stranger)], attesters, 2).ok).toBe(false);
    const changed = { ...s, quantity: s.quantity + 1n };
    expect(verifyStatement(changed, [signStatement(s, attesterKeys[0]), signStatement(s, attesterKeys[1])], attesters, 2).ok).toBe(false);
    expect(verifyStatement(s, [signStatement(s, attesterKeys[1]), signStatement(s, attesterKeys[2])], attesters, 2).ok).toBe(true);
  });
});
