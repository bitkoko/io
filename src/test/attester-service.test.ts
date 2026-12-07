// The attester service against a stranger on the internet: no request, however malformed or slow, may stop it. And against
// its own configuration: it does not start with one that would make what it signs mean less. Its
// Ethereum side is replaced here; protocol/gateway/test-bed/attester-service.gateway.test.ts runs it on real chains.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair } from "@solana/web3.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AttesterClient } from "@/migration/attester";
import { parseConfig, providerOf, startAttester, type RunningAttester } from "../../protocol/gateway/attester/service";

const MAX_IN_FLIGHT = 4;
const gateway = { programId: Keypair.generate().publicKey.toBase58(), genesisHash: Keypair.generate().publicKey.toBase58() };
const contract = "0x00000000000000000000000000000000000000aa";
const block = { number: 100n, hash: `0x${"11".repeat(32)}`, timestamp: 1_700_000_000n };
/** The block that created the reviewed contract. */
const CREATED = 40n;
/** A chain where nothing was ever transferred and nobody owns anything. */
const client = {
  getChainId: async () => 1,
  getBlock: async () => block,
  getLogs: async () => [],
  readContract: async () => `0x${"0".repeat(39)}1`,
  getCode: async ({ blockNumber }: { blockNumber?: bigint }) => (blockNumber !== undefined && blockNumber < CREATED ? "0x" : "0x6080"),
} as unknown as AttesterClient & { getChainId(): Promise<number> };

let dir: string;
let attester: RunningAttester;
const sockets: Socket[] = [];
const unhandled: unknown[] = [];
const note = (e: unknown) => void unhandled.push(e);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "bitkoko-attester-unit-"));
  process.on("unhandledRejection", note);
});
afterAll(() => {
  process.off("unhandledRejection", note);
  rmSync(dir, { recursive: true, force: true });
});
const providers = { primaryRpc: "https://eth.one.example/v2/key", secondaryRpc: "https://eth.two.example/v3/key" };
function start(o: { ethereum?: Record<string, string>; fromBlock?: string; primary?: typeof client; secondary?: typeof client } = {}) {
  const seed = ed25519.utils.randomPrivateKey();
  const config = parseConfig({
    listen: { host: "127.0.0.1", port: 0 },
    keyFile: "unused",
    dataDir: join(dir, "data"),
    ethereum: { chainId: "1", ...providers, ...o.ethereum },
    gateway,
    sources: [{ contract, standard: "ERC-721", fromBlock: o.fromBlock ?? "0" }],
    maxInFlight: MAX_IN_FLIGHT,
  });
  return startAttester(config, {
    signer: { publicKey: ed25519.getPublicKey(seed), sign: async (message) => ed25519.sign(message, seed) },
    clients: { primary: o.primary ?? client, secondary: o.secondary ?? client },
    lookStandsMs: 0,
    log: () => {},
  });
}
beforeEach(async () => {
  unhandled.length = 0;
  attester = await start();
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await attester.close();
});

/** Sends raw bytes, as a browser or `fetch` never would, and returns the socket. */
async function raw(bytes: string): Promise<Socket> {
  const { hostname, port } = new URL(attester.url);
  const socket = connect(Number(port), hostname);
  sockets.push(socket);
  await once(socket, "connect");
  socket.write(bytes);
  return socket;
}
async function answer(socket: Socket): Promise<string> {
  const [data] = (await once(socket, "data", { signal: AbortSignal.timeout(2_000) })) as [Buffer];
  return data.toString("utf8").split("\r\n")[0];
}
const health = async () => (await fetch(`${attester.url}/v1/health`)).status;

describe("the attester service, from a stranger", () => {
  // `new URL("//", base)` throws, and it stood outside the request's error handling: one request ended the process.
  for (const target of ["//", "///", "//:x", "http://"]) {
    it(`answers 404 to the request target ${target} and goes on`, async () => {
      const first = await answer(await raw(`GET ${target} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`)).catch(() => "no answer");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      expect(first).toBe("HTTP/1.1 404 Not Found");
      expect(await health()).toBe(200);
    });
  }

  it("goes on answering while strangers hold more unfinished requests than it handles at once", async () => {
    for (let i = 0; i < MAX_IN_FLIGHT * 3; i++) await raw("POST /v1/statements HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await health()).toBe(200);
    const request = { purpose: "migrate", target: Keypair.generate().publicKey.toBase58(), recipient: Keypair.generate().publicKey.toBase58(), chainId: "1", contract, tokenId: "7" };
    const statement = await fetch(`${attester.url}/v1/statements`, { method: "POST", body: JSON.stringify(request) });
    expect(statement.status).toBe(422);
    expect(((await statement.json()) as { refused: string }).refused).toMatch(/^Nothing has arrived at 0x/);
  });

  it("does not wait long for a request that is never finished", async () => {
    const socket = await raw("POST /v1/statements HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\n{");
    const started = Date.now();
    socket.resume(); // a socket closes only once what it received has been read
    await once(socket, "close", { signal: AbortSignal.timeout(20_000) });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 25_000);
});

describe("the attester service, badly configured (Grok's audits of 7deeb9a and b7f35cf)", () => {
  const local = (ethereum: Record<string, string>) =>
    start({ ethereum: { chainId: "31337", ...ethereum }, secondary: { ...client, getChainId: async () => 31337 } as typeof client }).catch((e: Error) => e);

  it("does not start with two URLs of one provider, except one node on this machine for the local chain", async () => {
    await expect(start({ ethereum: { secondaryRpc: "https://other.one.example/v2/key2" } })).rejects.toThrow("Both Ethereum providers are one.example");
    // The stand-in chain says it is chain 1, so it gets as far as that: past the check of the URLs.
    expect(await local({ primaryRpc: "http://127.0.0.1:8545", secondaryRpc: "http://localhost:8545" })).toMatchObject({ message: expect.stringContaining("reads chain 1, not 31337") });
    // The local chain's id does not let one remote provider stand for two.
    expect(await local({ secondaryRpc: "https://other.one.example/v2/key2" })).toMatchObject({ message: expect.stringContaining("Both Ethereum providers are one.example") });
  });

  it("does not start with two ways of writing this machine, on any chain but the local one", async () => {
    for (const [primaryRpc, secondaryRpc] of [
      ["http://127.0.0.1:8545", "http://localhost.:8545"],
      ["http://eth.localhost:8545", "http://eth.localhost.:8545"],
      ["http://127.0.0.1:8545", "http://[::ffff:127.0.0.1]:8545"],
      ["http://127.0.0.1:8545", "http://0.0.0.0:8545"],
    ]) {
      await expect(start({ ethereum: { primaryRpc, secondaryRpc } })).rejects.toThrow("Both Ethereum providers are this machine");
    }
  });

  it("tells providers apart by their own name, not by the endpoint's", () => {
    expect(providerOf("https://eth-mainnet.g.alchemy.com/v2/key")).toBe("alchemy.com");
    expect(providerOf("https://shape-mainnet.g.alchemy.com:8443/v2/another")).toBe("alchemy.com");
    expect(providerOf("https://eth-mainnet.alchemyapi.io/v2/key")).toBe("alchemy.com");
    expect(providerOf("https://mainnet.infura.io./v3/key")).toBe("infura.io");
    expect(providerOf("https://mainnet.infura.io../v3/key")).toBe("infura.io");
    expect(providerOf("https://a.example.co.uk")).not.toBe(providerOf("https://b.other.co.uk"));
    for (const here of ["http://127.0.0.1:8545", "http://localhost.:8546", "http://[::1]:8545", "http://127.1.2.3", "http://eth.localhost.", "http://[::ffff:127.0.0.1]", "http://[::127.0.0.1]", "http://0.0.0.0", "http://0:8545", "http://[::]", "http://2130706433"]) {
      expect(providerOf(here)).toBe("this machine");
    }
    expect(providerOf("http://[::ffff:10.0.0.5]:8545")).toBe(providerOf("http://10.0.0.5:8545"));
    expect(providerOf("http://10.0.0.5:8545")).not.toBe(providerOf("http://10.1.0.5:8545"));
  });

  it("does not start when its search for outflows would begin after the contract was created", async () => {
    await expect(start({ fromBlock: (CREATED + 1n).toString() })).rejects.toThrow(`The primary Ethereum provider has 0x00000000000000000000000000000000000000AA's code at block ${CREATED}`);
    await expect(start({ fromBlock: "100" })).rejects.toThrow("so a search for outflows that starts at block 100 would miss whatever moved before it");
    await (await start({ fromBlock: CREATED.toString() })).close();
    await (await start({ fromBlock: "12" })).close();
    // A provider that does not keep old state cannot say, so the service does not start on its word; from block 0 there is nothing to ask.
    const recent = { ...client, getCode: async () => Promise.reject(new Error("missing trie node")) } as unknown as typeof client;
    await expect(start({ fromBlock: CREATED.toString(), secondary: recent })).rejects.toThrow("The secondary Ethereum provider could not say whether 0x00000000000000000000000000000000000000AA existed at block 39");
    await (await start({ fromBlock: "0", secondary: recent })).close();
  });

  it("does not start when its search for outflows would begin after a provider's last final block", async () => {
    // A provider that says the contract was never there: only the finalized head stops the search.
    const nothing = { ...client, getCode: async () => "0x" } as unknown as typeof client;
    await expect(start({ fromBlock: "101", primary: nothing, secondary: nothing })).rejects.toThrow("The primary Ethereum provider has finalized block 100, and the search of 0x00000000000000000000000000000000000000AA's logs is set to start after it, at block 101");
    const behind = { ...nothing, getBlock: async () => ({ ...block, number: 99n }) } as unknown as typeof client;
    await expect(start({ fromBlock: "100", primary: nothing, secondary: behind })).rejects.toThrow("The secondary Ethereum provider has finalized block 99");
  });
});
