// The retirement router (protocol/gateway/eth/contracts/BitkokoRetirementRouter.sol; GATEWAY-SPEC §3) on a real EVM:
// it forwards an ERC-721, an ERC-1155 quantity and a Shared Storefront token to the retirement address named in the
// data, in the same transaction, and refuses everything after the deadline, so a late retirement reverts and the token
// stays with its holder. It never keeps a token.
//
// A Storefront copy its creator has not minted yet is minted into their wallet first, with no data, and only then
// retired: a transfer that mints would keep the router's data as the token's URI (Codex review of 31012d2, C1). The
// whole rest of the edition is minted, so a copy moved after the app's last check makes the retirement revert instead
// of minting (Codex re-review of c791668, C2). Proven here on the Storefront compiled from its verified source.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeAbiParameters, encodeFunctionData, getAddress, keccak256, stringToHex, type Address, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeploymentRoute, MigrationDeployment } from "@/migration/deployment";
import { isRetirementRouter, RETIREMENT_ROUTER_CODEHASH, routerData } from "@/migration/retirement-router";
import { mintCapacity, mintedBalance, mintFirstTransaction, unmintedShortfall } from "@/migration/storefront-mint";
import { anvil, CHAIN_ID, client, creator, deploy, ERC1155, ERC721, holder, read, REGISTRY, ROUTER, STOREFRONT, storefrontId, TEMPLATE_URI, wallet } from "./evm";
import { ETH_DIR } from "./setup";

let router: Address;
let erc721: Address;
let erc1155: Address;
let storefront: Address;
/** An address with no code and no key in this test, like a retirement address. */
const destination = (n: number) => getAddress(`0x${"d".repeat(36)}${n.toString(16).padStart(4, "0")}`);
const latest = async () => (await client.getBlock()).timestamp;

/** Sends a call as `account` and returns its receipt status, without throwing on a revert. */
async function sendAs(account: typeof holder, to: Address, data: Hex) {
  const hash = await wallet(account).sendTransaction({ to, data, gas: 500_000n });
  return (await client.waitForTransactionReceipt({ hash })).status;
}

/** A token's URI as raw bytes: the router's data is not UTF-8, so it is read as `bytes` (the same ABI layout as `string`). */
async function uriBytes(id: bigint) {
  const result = await client.call({ to: storefront, data: encodeFunctionData({ abi: STOREFRONT.abi, functionName: "uri", args: [id] }) });
  return decodeAbiParameters([{ type: "bytes" }], result.data!)[0];
}
const TEMPLATE = stringToHex(TEMPLATE_URI);

/** The creator mints `amount` of `id` into their own wallet, with the transaction the app's Gate sends. */
async function mintFirst(id: bigint, amount: bigint) {
  const tx = mintFirstTransaction({ ethereum: { chainId: CHAIN_ID.toString() } } as MigrationDeployment, { contract: storefront } as DeploymentRoute, creator.address, id, amount);
  expect(await sendAs(creator, tx.to, tx.data)).toBe("success");
}

/** The creator retires `amount` of `id` through the router, as the app's retirement does. */
const retireStorefront = async (id: bigint, amount: bigint, to: Address) =>
  sendAs(creator, storefront, encodeFunctionData({ abi: STOREFRONT.abi, functionName: "safeTransferFrom", args: [creator.address, router, id, amount, routerData(to, (await latest()) + 60n)] }));

// These tests send their transactions in a burst. Each gets a block of its own, dated at least a second after the last, so
// anvil's clock ends up most of a minute ahead. The other files share the chain and compare it with Solana's.
let before: Hex;
afterAll(async () => void (await anvil.revert({ id: before })));

beforeAll(async () => {
  before = await anvil.snapshot();
  router = await deploy(ROUTER);
  erc721 = await deploy(ERC721);
  erc1155 = await deploy(ERC1155);
  storefront = await deploy(STOREFRONT, ["Test Storefront", "TSTORE", await deploy(REGISTRY), TEMPLATE_URI]);
});

describe("the retirement router", () => {
  it("is the pinned build, deployed as built", async () => {
    const built = JSON.parse(readFileSync(join(ETH_DIR, "out/BitkokoRetirementRouter.sol/BitkokoRetirementRouter.json"), "utf8")) as { deployedBytecode: { object: Hex } };
    expect(keccak256(built.deployedBytecode.object)).toBe(RETIREMENT_ROUTER_CODEHASH);
    expect(isRetirementRouter(await client.getCode({ address: router }))).toBe(true);
    // Any other contract is not taken for it.
    expect(isRetirementRouter(await client.getCode({ address: erc721 }))).toBe(false);
    expect(isRetirementRouter(await client.getCode({ address: holder.address }))).toBe(false);
  });

  it("forwards an ERC-721 to the retirement address in the same transaction, and keeps nothing", async () => {
    const to = destination(721);
    await sendAs(holder, erc721, encodeFunctionData({ abi: ERC721.abi, functionName: "mint", args: [holder.address, 1n] }));
    const data = encodeFunctionData({ abi: ERC721.abi, functionName: "safeTransferFrom", args: [holder.address, router, 1n, routerData(to, (await latest()) + 60n)] });
    expect(await sendAs(holder, erc721, data)).toBe("success");
    expect(await read<Address>(erc721, ERC721.abi, "ownerOf", [1n])).toBe(to);
    expect(await read<bigint>(erc721, ERC721.abi, "balanceOf", [router])).toBe(0n);
  });

  it("forwards an ERC-1155 quantity", async () => {
    const to = destination(1155);
    await sendAs(holder, erc1155, encodeFunctionData({ abi: ERC1155.abi, functionName: "mint", args: [holder.address, 5n, 3n] }));
    const data = encodeFunctionData({ abi: ERC1155.abi, functionName: "safeTransferFrom", args: [holder.address, router, 5n, 3n, routerData(to, (await latest()) + 60n)] });
    expect(await sendAs(holder, erc1155, data)).toBe("success");
    expect(await read<bigint>(erc1155, ERC1155.abi, "balanceOf", [to, 5n])).toBe(3n);
    expect(await read<bigint>(erc1155, ERC1155.abi, "balanceOf", [router, 5n])).toBe(0n);
  });

  it("keeps a Storefront token's URI: an unminted copy is minted into the creator's wallet first, then retired", async () => {
    const to = destination(1);
    const id = storefrontId(creator.address, 9n, 1n);
    expect(await uriBytes(id)).toBe(TEMPLATE);
    // The creator "holds" the copy they have not minted: balanceOf counts it, the minted balance does not.
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, id])).toBe(1n);
    expect(await mintedBalance(client, storefront, creator.address, id)).toBe(0n);
    expect(await unmintedShortfall(client, storefront, creator.address, id, 1n)).toBe(1n);
    expect(await mintCapacity(client, storefront, creator.address, id)).toBe(1n);

    await mintFirst(id, 1n);
    expect(await uriBytes(id)).toBe(TEMPLATE);
    expect(await unmintedShortfall(client, storefront, creator.address, id, 1n)).toBe(0n);
    expect(await mintCapacity(client, storefront, creator.address, id)).toBe(0n);

    expect(await retireStorefront(id, 1n, to)).toBe("success");
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [to, id])).toBe(1n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [router, id])).toBe(0n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, id])).toBe(0n);
    expect(await uriBytes(id)).toBe(TEMPLATE);
  });

  it("keeps the URI on a partial lazy mint too: some copies minted, the rest of the edition minted first", async () => {
    const to = destination(2);
    const id = storefrontId(creator.address, 10n, 5n);
    // One of five copies minted already; retiring three would mint the missing two inside the transfer.
    await mintFirst(id, 1n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, id])).toBe(5n);
    expect(await mintedBalance(client, storefront, creator.address, id)).toBe(1n);
    expect(await unmintedShortfall(client, storefront, creator.address, id, 3n)).toBe(2n);
    expect(await mintCapacity(client, storefront, creator.address, id)).toBe(4n);

    // The app mints all four still unminted, not only the two the retirement needs.
    await mintFirst(id, 4n);
    expect(await mintCapacity(client, storefront, creator.address, id)).toBe(0n);
    expect(await retireStorefront(id, 3n, to)).toBe("success");
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [to, id])).toBe(3n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [router, id])).toBe(0n);
    // The two not retired stay in the creator's wallet, minted, and the token's URI is what it was.
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, id])).toBe(2n);
    expect(await mintedBalance(client, storefront, creator.address, id)).toBe(2n);
    expect(await uriBytes(id)).toBe(TEMPLATE);
  });

  it("is why the app mints first: a retirement that mints, fully or partly, writes the router's data as the URI", async () => {
    // The cases the app refuses to retire (retire-check.ts refuses while mintCapacity is above 0).
    const full = storefrontId(creator.address, 11n, 1n);
    expect(await unmintedShortfall(client, storefront, creator.address, full, 1n)).toBe(1n);
    const fullData = routerData(destination(3), (await latest()) + 60n);
    expect(await sendAs(creator, storefront, encodeFunctionData({ abi: STOREFRONT.abi, functionName: "safeTransferFrom", args: [creator.address, router, full, 1n, fullData] }))).toBe("success");
    expect(await uriBytes(full)).toBe(fullData);

    const partial = storefrontId(creator.address, 12n, 3n);
    await mintFirst(partial, 1n);
    expect(await unmintedShortfall(client, storefront, creator.address, partial, 2n)).toBe(1n);
    const partialData = routerData(destination(4), (await latest()) + 60n);
    expect(await sendAs(creator, storefront, encodeFunctionData({ abi: STOREFRONT.abi, functionName: "safeTransferFrom", args: [creator.address, router, partial, 2n, partialData] }))).toBe("success");
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [destination(4), partial])).toBe(2n);
    expect(await uriBytes(partial)).toBe(partialData);
  });

  it("is why the app mints the whole rest of the edition: with copies left to mint, a copy moved after the check lets the retirement mint (C2)", async () => {
    const id = storefrontId(creator.address, 13n, 5n);
    await mintFirst(id, 3n);
    // Enough copies exist for this retirement, but two more could still be minted: the app refuses this state.
    expect(await unmintedShortfall(client, storefront, creator.address, id, 3n)).toBe(0n);
    expect(await mintCapacity(client, storefront, creator.address, id)).toBe(2n);
    const data = routerData(destination(5), (await latest()) + 60n);
    // Another wallet session (or an approved operator) moves a copy while that request is pending.
    expect(await sendAs(creator, storefront, encodeFunctionData({ abi: STOREFRONT.abi, functionName: "safeTransferFrom", args: [creator.address, holder.address, id, 1n, "0x"] }))).toBe("success");
    expect(await uriBytes(id)).toBe(TEMPLATE);
    // No on-chain balance assertion binds the earlier check: this transfer now mints one missing copy.
    expect(await sendAs(creator, storefront, encodeFunctionData({ abi: STOREFRONT.abi, functionName: "safeTransferFrom", args: [creator.address, router, id, 3n, data] }))).toBe("success");
    expect(await uriBytes(id)).toBe(data);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [destination(5), id])).toBe(3n);
  });

  it("keeps the URI through that race once the whole edition is minted: the retirement reverts instead (C2)", async () => {
    const id = storefrontId(creator.address, 14n, 5n);
    await mintFirst(id, 5n);
    expect(await mintCapacity(client, storefront, creator.address, id)).toBe(0n);
    const data = routerData(destination(6), (await latest()) + 60n);
    // A copy leaves the wallet after the app's last check, as above.
    expect(await sendAs(creator, storefront, encodeFunctionData({ abi: STOREFRONT.abi, functionName: "safeTransferFrom", args: [creator.address, holder.address, id, 1n, "0x"] }))).toBe("success");
    // Retiring all five prepared before it: the missing copy cannot be minted, so nothing moves and the URI holds.
    expect(await sendAs(creator, storefront, encodeFunctionData({ abi: STOREFRONT.abi, functionName: "safeTransferFrom", args: [creator.address, router, id, 5n, data] }))).toBe("reverted");
    expect(await uriBytes(id)).toBe(TEMPLATE);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [destination(6), id])).toBe(0n);
    expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [creator.address, id])).toBe(4n);
    // A retirement of the copies the wallet still holds goes through and leaves the URI as it was.
    expect(await retireStorefront(id, 4n, destination(6))).toBe("success");
    expect(await uriBytes(id)).toBe(TEMPLATE);
  });

  it("refuses a retirement past its deadline: the transfer reverts and the token stays with its holder", async () => {
    await sendAs(holder, erc721, encodeFunctionData({ abi: ERC721.abi, functionName: "mint", args: [holder.address, 2n] }));
    const late = encodeFunctionData({ abi: ERC721.abi, functionName: "safeTransferFrom", args: [holder.address, router, 2n, routerData(destination(2), (await latest()) - 1n)] });
    expect(await sendAs(holder, erc721, late)).toBe("reverted");
    expect(await read<Address>(erc721, ERC721.abi, "ownerOf", [2n])).toBe(holder.address);
    await sendAs(holder, erc1155, encodeFunctionData({ abi: ERC1155.abi, functionName: "mint", args: [holder.address, 6n, 2n] }));
    const late1155 = encodeFunctionData({ abi: ERC1155.abi, functionName: "safeTransferFrom", args: [holder.address, router, 6n, 2n, routerData(destination(6), (await latest()) - 1n)] });
    expect(await sendAs(holder, erc1155, late1155)).toBe("reverted");
    expect(await read<bigint>(erc1155, ERC1155.abi, "balanceOf", [holder.address, 6n])).toBe(2n);
  });

  it("refuses a transfer with no destination, to the zero address or itself, and a batch of several", async () => {
    await sendAs(holder, erc721, encodeFunctionData({ abi: ERC721.abi, functionName: "mint", args: [holder.address, 3n] }));
    const at = async (data: Hex) => sendAs(holder, erc721, encodeFunctionData({ abi: ERC721.abi, functionName: "safeTransferFrom", args: [holder.address, router, 3n, data] }));
    const soon = (await latest()) + 60n;
    expect(await at("0x")).toBe("reverted");
    expect(await at(routerData("0x0000000000000000000000000000000000000000", soon))).toBe("reverted");
    expect(await at(routerData(router, soon))).toBe("reverted");
    expect(await read<Address>(erc721, ERC721.abi, "ownerOf", [3n])).toBe(holder.address);
    // A batch of two calls the batch hook, which refuses: nothing moves.
    for (const id of [7n, 8n]) await sendAs(holder, erc1155, encodeFunctionData({ abi: ERC1155.abi, functionName: "mint", args: [holder.address, id, 1n] }));
    const batch = encodeFunctionData({ abi: ERC1155.abi, functionName: "safeBatchTransferFrom", args: [holder.address, router, [7n, 8n], [1n, 1n], routerData(destination(7), soon)] });
    expect(await sendAs(holder, erc1155, batch)).toBe("reverted");
    expect(await read<bigint>(erc1155, ERC1155.abi, "balanceOf", [holder.address, 7n])).toBe(1n);
    expect(await read<bigint>(erc1155, ERC1155.abi, "balanceOf", [holder.address, 8n])).toBe(1n);
    // OpenZeppelin v5 delivers a one-token batch through the single-token hook: forwarded like any single transfer.
    const one = encodeFunctionData({ abi: ERC1155.abi, functionName: "safeBatchTransferFrom", args: [holder.address, router, [7n], [1n], routerData(destination(7), soon)] });
    expect(await sendAs(holder, erc1155, one)).toBe("success");
    expect(await read<bigint>(erc1155, ERC1155.abi, "balanceOf", [destination(7), 7n])).toBe(1n);
    expect(await read<bigint>(erc1155, ERC1155.abi, "balanceOf", [router, 7n])).toBe(0n);
  });
});
