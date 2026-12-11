// The attester service against a stranger on the internet: no request, however malformed or slow, may stop it. And against
// its own configuration: it does not start with one that would make what it signs mean less. Its
// Ethereum side is replaced here; protocol/gateway/test-bed/attester-service.gateway.test.ts runs it on real chains.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair } from "@solana/web3.js";
import { createPublicClient, http } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttesterClient } from "@/migration/attester";
import {
  isThisMachineAddress,
  MAX_PROVIDER_ANSWER,
  parseConfig,
  providerFetch,
  providerOf,
  resolvedProviderOf,
  startAttester,
  type MachineAddresses,
  type ResolveHost,
  type RunningAttester,
} from "../../protocol/gateway/attester/service";

const MAX_IN_FLIGHT = 4;
const gateway = { programId: Keypair.generate().publicKey.toBase58(), genesisHash: Keypair.generate().publicKey.toBase58() };
const contract = "0x00000000000000000000000000000000000000aa";
const block = { number: 100n, hash: `0x${"11".repeat(32)}`, timestamp: 1_700_000_000n };
/** The block that created the reviewed contract. */
const CREATED = 40n;
/** A chain where nothing was ever transferred and nobody owns anything, and the reviewed contract was created at `created`. */
const createdAt = (created: bigint) =>
  ({
    getChainId: async () => 1,
    getBlock: async () => block,
    getLogs: async () => [],
    readContract: async () => `0x${"0".repeat(39)}1`,
    getCode: async ({ blockNumber }: { blockNumber?: bigint }) => (blockNumber !== undefined && blockNumber < created ? "0x" : "0x6080"),
  }) as unknown as AttesterClient & { getChainId(): Promise<number> };
const client = createdAt(CREATED);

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
/** Names as this machine's resolver would answer them: public ones that lead back here (as localtest.me and lvh.me do), and the rest elsewhere. */
const HERE: Record<string, string[]> = {
  "localtest.me": ["127.0.0.1"],
  "lvh.me": ["127.0.0.1"],
  "127.0.0.1.nip.io": ["127.0.0.1"],
  "v6.example": ["2001:db8::1", "::1"],
  "mapped.example": ["::ffff:127.0.0.1"],
  "attester-host.example": ["192.0.2.20"],
};
const names: ResolveHost = async (host) => {
  if (host === "nowhere.example") throw new Error("ENOTFOUND");
  return HERE[host] ?? ["198.51.100.7"];
};
/** The attester's own machine, as its network interfaces list it: loopback, a LAN address, a global IPv6 one and a public one. */
const OWN = ["127.0.0.1", "::1", "fe80::1", "10.0.0.20", "2001:db8:5::20", "192.0.2.20"];
const own: MachineAddresses = () => OWN;
function start(o: { ethereum?: Record<string, string>; fromBlock?: string; primary?: typeof client; secondary?: typeof client; resolve?: ResolveHost } = {}) {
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
    resolve: o.resolve ?? names,
    addresses: own,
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

describe("the attester service, badly configured (Grok's audits of 7deeb9a, b7f35cf and 3a15c10, and its re-check of 40b1226)", () => {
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

  it("does not start with a name for this machine that its own name does not show, on any chain but the local one", async () => {
    for (const secondaryRpc of ["http://localtest.me:8545", "http://lvh.me:8545", "http://127.0.0.1.nip.io:8545", "http://v6.example:8545", "http://mapped.example:8545", "http://ip6-localhost:8545", "http://ip6-loopback:8545", "http://localhost.localdomain:8545"]) {
      await expect(start({ ethereum: { primaryRpc: "http://127.0.0.1:8545", secondaryRpc } })).rejects.toThrow("Both Ethereum providers are this machine");
    }
    // On the local chain the same pair is one node, and allowed: the stand-in chain says it is chain 1, so it gets that far.
    expect(await local({ primaryRpc: "http://127.0.0.1:8545", secondaryRpc: "http://localtest.me:8545" })).toMatchObject({ message: expect.stringContaining("reads chain 1, not 31337") });
    await expect(start({ ethereum: { secondaryRpc: "https://nowhere.example" } })).rejects.toThrow("nowhere.example does not resolve here");
  });

  it("does not start with this machine's own LAN or public address beside its loopback one, on any chain but the local one", async () => {
    for (const secondaryRpc of ["http://10.0.0.20:8545", "http://[2001:db8:5::20]:8545", "http://[2001:db8:5:0:0:0:0:20]:8545", "http://[::ffff:10.0.0.20]:8545", "http://192.0.2.20:8545", "http://attester-host.example:8545"]) {
      await expect(start({ ethereum: { primaryRpc: "http://127.0.0.1:8545", secondaryRpc } })).rejects.toThrow("Both Ethereum providers are this machine");
    }
    // Neither side need look like loopback: the LAN address and the public one are one machine too.
    await expect(start({ ethereum: { primaryRpc: "http://10.0.0.20:8545", secondaryRpc: "http://192.0.2.20:8545" } })).rejects.toThrow("Both Ethereum providers are this machine");
    // Another machine on the same LAN is another provider.
    await (await start({ ethereum: { primaryRpc: "http://127.0.0.1:8545", secondaryRpc: "http://10.0.0.21:8545" } })).close();
    // On the local chain the pair is one node, and allowed: the stand-in chain says it is chain 1, so it gets that far.
    expect(await local({ primaryRpc: "http://127.0.0.1:8545", secondaryRpc: "http://10.0.0.20:8545" })).toMatchObject({ message: expect.stringContaining("reads chain 1, not 31337") });
  });

  it("stops signing when a provider's name comes to lead to this machine, or away from it", async () => {
    const answers = { ...HERE };
    const changing: ResolveHost = async (host) => answers[host] ?? ["198.51.100.7"];
    const statement = { purpose: "migrate", target: Keypair.generate().publicKey.toBase58(), recipient: Keypair.generate().publicKey.toBase58(), chainId: "1", contract, tokenId: "7" };
    const ask = async (running: RunningAttester) => {
      const res = await fetch(`${running.url}/v1/health`);
      const signed = await fetch(`${running.url}/v1/statements`, { method: "POST", body: JSON.stringify(statement) });
      return { status: res.status, body: (await res.json()) as { error?: string; providersDistinct?: boolean }, statement: signed.status };
    };
    const running = await start({ ethereum: { primaryRpc: "http://127.0.0.1:8545", secondaryRpc: "https://rpc.drifting.example" }, resolve: changing });
    try {
      expect(await ask(running)).toMatchObject({ status: 200, body: { providersDistinct: true }, statement: 422 });
      answers["rpc.drifting.example"] = ["10.0.0.20"];
      // What health says cannot be signed is not signed either.
      expect(await ask(running)).toMatchObject({ status: 503, body: { error: expect.stringContaining("Both Ethereum providers are this machine") }, statement: 503 });
    } finally {
      await running.close();
    }
    // Two remote providers, one of which comes to lead here: still two, but every connection is held to where it led at the start.
    delete answers["rpc.drifting.example"];
    const remote = await start({ ethereum: { secondaryRpc: "https://rpc.drifting.example" }, resolve: changing });
    try {
      expect(await ask(remote)).toMatchObject({ status: 200 });
      answers["rpc.drifting.example"] = ["127.0.0.1"];
      expect(await ask(remote)).toMatchObject({ status: 503, body: { error: expect.stringContaining("the secondary Ethereum provider's name now leads to this machine") }, statement: 503 });
    } finally {
      await remote.close();
    }
  });

  it("reads from a provider only over a connection that ends where the provider did at the start", async () => {
    const asked: string[] = [];
    const node = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        asked.push(body);
        const { id } = JSON.parse(body) as { id: number };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x1" }));
      });
    });
    await new Promise<void>((resolve) => node.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(node.address() as { port: number }).port}`;
    const read = (thisMachine: boolean, addresses: MachineAddresses = () => []) =>
      createPublicClient({ transport: http(url, { retryCount: 0, fetchFn: providerFetch("secondary", thisMachine, addresses) }) }).getChainId();
    try {
      // A provider that was this machine at the start is read from here.
      expect(await read(true)).toBe(1);
      expect(asked).toHaveLength(1);
      // One that was elsewhere is not: a name that has come to answer this machine's address reaches here, and nothing is sent.
      await expect(read(false)).rejects.toThrow("reached 127.0.0.1, which is this machine; when the service started it was not this machine");
      expect(asked).toHaveLength(1);
      // And one that was this machine is not read from elsewhere: here the far end is not in the list of this machine's addresses.
      const elsewhere = createPublicClient({
        transport: http(url, { retryCount: 0, fetchFn: providerFetch("primary", true, () => ["10.0.0.20"]) }),
      }).getChainId();
      await expect(elsewhere).resolves.toBe(1); // 127.0.0.1 is always this machine, whatever the list says
      // A connection kept open between requests is checked again, and its answers still come through.
      const kept = createPublicClient({ transport: http(url, { retryCount: 0, fetchFn: providerFetch("primary", true, () => []) }) });
      for (let i = 0; i < 3; i++) expect(await kept.getChainId()).toBe(1);
    } finally {
      await new Promise<void>((resolve) => node.close(() => resolve()));
    }
  });

  it("settles on whatever a provider answers, and holds no more of an answer than viem would read (Grok's re-check of 214be56)", async () => {
    // A provider writing raw bytes, as no well-behaved server would.
    const answering = async (reply: (socket: Socket) => void) => {
      const server = createTcpServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", () => reply(socket));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
    };
    const fetchOf = providerFetch("primary", true, () => []);
    const settles = async (reply: (socket: Socket) => void, init: RequestInit = {}) => {
      const provider = await answering(reply);
      const started = Date.now();
      try {
        const outcome = await fetchOf(provider.url, { method: "POST", body: "{}", ...init }).then(
          (r) => `status ${r.status}`,
          (e: Error) => `${e.name}: ${e.message}`,
        );
        return { outcome, ms: Date.now() - started };
      } finally {
        await provider.close();
      }
    };
    const json = (body: string, head = "") => (socket: Socket) => socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n${head}Content-Length: ${body.length}\r\n\r\n${body}`);

    expect((await settles(json('{"jsonrpc":"2.0","id":1,"result":"0x1"}'))).outcome).toBe("status 200");
    // An upgrade never came as an answer, and the fetch waited for ever; a status Response cannot carry threw where nothing caught it.
    expect((await settles((s) => s.write("HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n"))).outcome).toContain("answered with status 101");
    expect((await settles((s) => s.end("HTTP/1.1 600 Odd\r\nContent-Length: 2\r\n\r\n{}"))).outcome).toContain("answered with status 600");
    // Node takes another 1xx for a note before the answer, so an answer that never follows is refused too.
    expect((await settles((s) => s.end("HTTP/1.1 199 Odd\r\nContent-Length: 2\r\n\r\n{}"))).outcome).toMatch(/^Error: /);
    // An answer cut off before its end.
    expect((await settles((s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"))).outcome).toMatch(/cut off|aborted|closed before/);
    // One that says it is too large is refused before any of it is read; one that only grows, once it passes the limit.
    const declared = await settles((s) => s.write(`HTTP/1.1 200 OK\r\nContent-Length: ${MAX_PROVIDER_ANSWER + 1}\r\n\r\n`));
    expect(declared.outcome).toContain(`larger than ${MAX_PROVIDER_ANSWER} bytes`);
    expect(declared.ms).toBeLessThan(1_000);
    const piece = Buffer.concat([Buffer.from(`${(1 << 20).toString(16)}\r\n`), Buffer.alloc(1 << 20, 0x61), Buffer.from("\r\n")]);
    let sent = 0;
    const endless = (socket: Socket) => {
      socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
      const more = () => {
        while (!socket.destroyed && sent < 64) {
          sent++;
          if (!socket.write(piece)) return void socket.once("drain", more);
        }
      };
      more();
    };
    expect((await settles(endless)).outcome).toContain(`larger than ${MAX_PROVIDER_ANSWER} bytes`);
    expect(sent).toBeLessThan(64);
    // A provider that stops halfway is let go when the caller gives up, as viem does on its timeout.
    const stalled = await settles((s) => s.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"), { signal: AbortSignal.timeout(200) });
    expect(stalled.outcome).toMatch(/^AbortError: /);
    expect(stalled.ms).toBeLessThan(2_000);
    const silent = await settles(() => {}, { signal: AbortSignal.timeout(200) });
    expect(silent.outcome).toMatch(/^AbortError: /);
    expect(unhandled).toEqual([]);
  });

  describe("an answer that comes in pieces", () => {
    // Writes frames as fast as the connection takes them, then ends it with the last one.
    const pour = (socket: Socket, frames: Buffer[], last: string) => {
      let i = 0;
      const more = () => {
        while (i < frames.length) if (!socket.write(frames[i++])) return void socket.once("drain", more);
        socket.end(last);
      };
      more();
    };
    // Pieces sent as chunks of an answer that gives no length.
    const chunked = (pieces: Buffer[]) => (socket: Socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n");
      pour(socket, pieces.map((p) => Buffer.concat([Buffer.from(`${p.length.toString(16)}\r\n`), p, Buffer.from("\r\n")])), "0\r\n\r\n");
    };
    // Pieces of an answer that gives its length, true or not; the connection closes after the last piece.
    const sized = (pieces: Buffer[], length = pieces.reduce((n, p) => n + p.length, 0)) => (socket: Socket) => {
      socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`);
      pour(socket, pieces, "");
    };
    // An HTTP/1.0 answer with no length runs until the connection closes.
    const untilClosed = (pieces: Buffer[]) => (socket: Socket) => {
      socket.write("HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n");
      pour(socket, pieces, "");
    };
    const serve = async (reply: (socket: Socket) => void) => {
      const server = createTcpServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", () => reply(socket));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
    };
    const read = async (reply: (socket: Socket) => void, signal?: AbortSignal) => {
      const provider = await serve(reply);
      try {
        const res = await providerFetch("primary", true, () => [])(provider.url, { method: "POST", body: "{}", signal });
        return Buffer.from(await res.arrayBuffer());
      } finally {
        await provider.close();
      }
    };
    // Bytes whose order shows: no two neighbouring runs of 256 are alike.
    const pattern = (n: number) => {
      const bytes = Buffer.alloc(n);
      for (let i = 0; i < n; i++) bytes[i] = (i * 31 + (i >>> 8)) & 0xff;
      return bytes;
    };
    const cut = (whole: Buffer, size: (i: number) => number) => {
      const pieces: Buffer[] = [];
      for (let at = 0, i = 0; at < whole.length; i++) {
        pieces.push(whole.subarray(at, at + size(i)));
        at += size(i);
      }
      return pieces;
    };
    const varied = (i: number) => 1 + ((i * 7919) % 70_000);
    const limit = pattern(MAX_PROVIDER_ANSWER);

    it("puts an answer sent in pieces back together byte for byte, up to the limit exactly (Grok's re-check of 8f09561)", async () => {
      // A whole JSON-RPC answer one byte at a time, as viem reads it.
      const rpc = Buffer.from('{"jsonrpc":"2.0","id":1,"result":"0x1"}');
      const oneByOne = await serve(chunked([...rpc].map((b) => Buffer.from([b]))));
      try {
        const viaViem = createPublicClient({ transport: http(oneByOne.url, { retryCount: 0, fetchFn: providerFetch("primary", true, () => []) }) });
        expect(await viaViem.getChainId()).toBe(1);
      } finally {
        await oneByOne.close();
      }
      // Past several doublings of the buffer, every byte where it was sent.
      const some = pattern(1_000_000);
      expect((await read(chunked(cut(some, varied)))).equals(some)).toBe(true);
      // The limit itself is allowed; a byte more is not.
      const atLimit = cut(limit, () => 1 << 20);
      expect((await read(chunked(atLimit))).equals(limit)).toBe(true);
      await expect(read(chunked([...atLimit, Buffer.from("x")]))).rejects.toThrow(`larger than ${MAX_PROVIDER_ANSWER} bytes`);
      expect(unhandled).toEqual([]);
    });

    it("reads an answer that gives its length, or runs until the connection closes, the same way (Grok's re-check of f8ed9e8)", async () => {
      expect((await read(sized([]))).length).toBe(0);
      for (const n of [1, 65_535, 65_536, 65_537, 300_000]) {
        const bytes = pattern(n);
        expect((await read(sized(cut(bytes, varied)))).equals(bytes)).toBe(true);
        expect((await read(untilClosed(cut(bytes, varied)))).equals(bytes)).toBe(true);
      }
      expect((await read(sized(cut(limit, varied)))).equals(limit)).toBe(true);
      expect((await read(untilClosed(cut(limit, varied)))).equals(limit)).toBe(true);
      await expect(read(untilClosed([...cut(limit, varied), Buffer.from("x")]))).rejects.toThrow(`larger than ${MAX_PROVIDER_ANSWER} bytes`);
      // A length the bytes do not reach is an answer cut off; bytes past the length given are never part of it.
      await expect(read(sized([Buffer.from("SHORT")], 1000))).rejects.toThrow();
      const past = await read((socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nHELLO-EXTRA")).then(
        (body) => body.toString(),
        () => "refused",
      );
      expect(["HELLO", "refused"]).toContain(past);
      expect(unhandled).toEqual([]);
    });

    it("holds no more than the bytes that came, whatever length an answer gives (Grok's re-check of f8ed9e8)", async () => {
      // An answer that says it is as long as the limit and sends one byte held the whole limit until it ended.
      const sizes: number[] = [];
      const alloc = Buffer.alloc.bind(Buffer);
      const spy = vi.spyOn(Buffer, "alloc").mockImplementation((n, ...rest) => (sizes.push(n), alloc(n, ...rest)));
      const stop = new AbortController();
      try {
        const reading = read((socket) => socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${MAX_PROVIDER_ANSWER}\r\n\r\n{`), stop.signal);
        await new Promise((resolve) => setTimeout(resolve, 200));
        stop.abort();
        await expect(reading).rejects.toMatchObject({ name: "AbortError" });
      } finally {
        spy.mockRestore();
      }
      expect(sizes.length).toBeGreaterThan(0);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(65_536);
      // A short answer that gives its length takes only that much.
      sizes.length = 0;
      const spy2 = vi.spyOn(Buffer, "alloc").mockImplementation((n, ...rest) => (sizes.push(n), alloc(n, ...rest)));
      try {
        expect((await read(sized([Buffer.from("HELLO")]))).toString()).toBe("HELLO");
      } finally {
        spy2.mockRestore();
      }
      expect(sizes).toContain(5);
      expect(Math.max(...sizes)).toBeLessThan(65_536);
      expect(unhandled).toEqual([]);
    });

    it("grows its buffer step by step with the bytes that came, and stops at the length an answer gives (Grok's re-check of 1aad0db)", async () => {
      // Counts only the fetch's own buffers, and gives the largest it asked for.
      const alloc = Buffer.alloc.bind(Buffer);
      const largest = async (run: (sizes: number[]) => Promise<unknown>) => {
        const sizes: number[] = [];
        const spy = vi.spyOn(Buffer, "alloc").mockImplementation((n, ...rest) => {
          if (new Error().stack?.includes("attester/service")) sizes.push(n);
          return alloc(n, ...rest);
        });
        try {
          await run(sizes);
        } finally {
          spy.mockRestore();
        }
        return Math.max(...sizes);
      };
      const first = (n: number) => cut(limit.subarray(0, n), () => 1 << 16);

      // With no length it starts at 64 KiB and doubles: at most twice the bytes that came, never past the limit.
      const doubling: [number, number][] = [
        [1, 65_536],
        [65_536, 65_536],
        [65_537, 131_072],
        [131_072, 131_072],
        [131_073, 262_144],
        [4_194_304, 4_194_304],
        [4_194_305, 8_388_608],
        [8_388_608, 8_388_608],
        [8_388_609, MAX_PROVIDER_ANSWER],
        [MAX_PROVIDER_ANSWER, MAX_PROVIDER_ANSWER],
      ];
      for (const [sent, held] of doubling) {
        const got = await largest(async () => expect((await read(untilClosed(first(sent)))).equals(limit.subarray(0, sent))).toBe(true));
        expect(got, `${sent} bytes, no length`).toBe(held);
      }
      // A whole answer that gives its length ends in a buffer of exactly that length.
      for (const n of [0, 1, 65_535, 65_536, 65_537, 300_000, MAX_PROVIDER_ANSWER]) {
        const got = await largest(async () => expect((await read(sized(first(n)))).equals(limit.subarray(0, n))).toBe(true));
        expect(got, `${n} bytes, as given`).toBe(n);
      }
      // One that gives a length and stops short holds 64 KiB at first, less if it gives less, and never more than it gives.
      const short: [number, number, number][] = [
        [5, 1, 5],
        [65_535, 1, 65_535],
        [65_536, 1, 65_536],
        [65_537, 1, 65_536],
        [300_000, 262_145, 300_000],
        [MAX_PROVIDER_ANSWER, 1, 65_536],
      ];
      for (const [given, sent, held] of short) {
        const got = await largest(async (sizes) => {
          const stop = new AbortController();
          const reading = read((socket) => {
            socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${given}\r\n\r\n`);
            for (const piece of first(sent)) socket.write(piece);
          }, stop.signal);
          await vi.waitFor(() => expect(Math.max(...sizes)).toBe(held), { timeout: 5_000 });
          stop.abort();
          await expect(reading).rejects.toMatchObject({ name: "AbortError" });
        });
        expect(got, `${sent} of ${given} bytes`).toBe(held);
      }
      expect(unhandled).toEqual([]);
    });
  });

  it("tells providers apart by their own name, not by the endpoint's", async () => {
    const none: string[] = [];
    expect(providerOf("https://eth-mainnet.g.alchemy.com/v2/key")).toBe("alchemy.com");
    expect(providerOf("https://shape-mainnet.g.alchemy.com:8443/v2/another")).toBe("alchemy.com");
    expect(providerOf("https://eth-mainnet.alchemyapi.io/v2/key")).toBe("alchemy.com");
    expect(providerOf("https://mainnet.infura.io./v3/key")).toBe("infura.io");
    expect(providerOf("https://mainnet.infura.io../v3/key")).toBe("infura.io");
    expect(providerOf("https://a.example.co.uk")).not.toBe(providerOf("https://b.other.co.uk"));
    for (const here of ["http://127.0.0.1:8545", "http://localhost.:8546", "http://[::1]:8545", "http://127.1.2.3", "http://eth.localhost.", "http://[::ffff:127.0.0.1]", "http://[::127.0.0.1]", "http://0.0.0.0", "http://0:8545", "http://[::]", "http://2130706433"]) {
      expect(providerOf(here, none)).toBe("this machine");
    }
    expect(providerOf("http://[::ffff:10.0.0.5]:8545", none)).toBe(providerOf("http://10.0.0.5:8545", none));
    expect(providerOf("http://10.0.0.5:8545", none)).not.toBe(providerOf("http://10.1.0.5:8545", none));
    // This machine's own addresses, from its network interfaces, however written (Grok's re-check of 40b1226).
    for (const here of ["http://10.0.0.20:8545", "http://[::ffff:10.0.0.20]", "http://[::ffff:a00:14]", "http://[2001:db8:5::20]", "http://[2001:DB8:5:0::20]", "http://192.0.2.20"]) {
      expect(providerOf(here, OWN)).toBe("this machine");
    }
    expect(providerOf("http://10.0.0.21:8545", OWN)).toBe("10.0.0.21");
    // 127. is an address's beginning, not a name's (Grok's audit of 3a15c10, 5): a name is looked up instead.
    expect(providerOf("https://127.com/rpc", none)).toBe("127.com");
    expect(providerOf("http://127.0.0.1.nip.io:8545", none)).toBe("nip.io");
    expect(await resolvedProviderOf("http://127.0.0.1.nip.io:8545", names, none)).toBe("this machine");
    expect(await resolvedProviderOf("http://attester-host.example:8545", names, OWN)).toBe("this machine");
    expect(await resolvedProviderOf("http://attester-host.example:8545", names, none)).toBe("attester-host.example");
    expect(await resolvedProviderOf("https://eth-mainnet.g.alchemy.com/v2/key", names, OWN)).toBe("alchemy.com");
    for (const here of ["127.0.0.1", "127.255.0.9", "0.0.0.0", "::1", "::", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "::ffff:0:0"]) expect(isThisMachineAddress(here, none)).toBe(true);
    for (const there of ["10.0.0.5", "128.0.0.1", "::ffff:10.0.0.5", "2001:db8::1", "fe80::1", "1::", "::2", "127.com"]) expect(isThisMachineAddress(there, none)).toBe(false);
    for (const here of ["10.0.0.20", "::ffff:10.0.0.20", "::10.0.0.20", "fe80::1", "fe80::1%lo0", "2001:db8:5::20", "2001:0db8:0005:0000:0000:0000:0000:0020"]) expect(isThisMachineAddress(here, OWN)).toBe(true);
    for (const there of ["10.0.0.21", "2001:db8:5::21", "fe80::2", "192.0.2.21"]) expect(isThisMachineAddress(there, OWN)).toBe(false);
  });

  it("does not start unless its search for outflows begins at the contract's creation, or at block 0", async () => {
    await expect(start({ fromBlock: (CREATED + 1n).toString() })).rejects.toThrow(`The primary Ethereum provider has 0x00000000000000000000000000000000000000AA's code at block ${CREATED}`);
    await expect(start({ fromBlock: "100" })).rejects.toThrow("so a search for outflows that starts at block 100 would miss whatever moved before it");
    await (await start({ fromBlock: CREATED.toString() })).close();
    // Before the creation the provider's "no code" proves nothing about where the contract begins (Grok's audit of 3a15c10, 3).
    await expect(start({ fromBlock: "12" })).rejects.toThrow("has no code for 0x00000000000000000000000000000000000000AA at block 12");
    // A provider that answers "no code" for old state it does not keep answers so at the creation block too.
    const forgetful = { ...client, getCode: async () => "0x" } as unknown as typeof client;
    await expect(start({ fromBlock: CREATED.toString(), primary: forgetful, secondary: forgetful })).rejects.toThrow(`The primary Ethereum provider has no code for 0x00000000000000000000000000000000000000AA at block ${CREATED}`);
    // One that refuses cannot say either, so the service does not start on its word; from block 0 there is nothing to ask.
    const recent = { ...client, getCode: async () => Promise.reject(new Error("missing trie node")) } as unknown as typeof client;
    await expect(start({ fromBlock: CREATED.toString(), secondary: recent })).rejects.toThrow("The secondary Ethereum provider could not say whether 0x00000000000000000000000000000000000000AA existed at blocks 39 and 40");
    await (await start({ fromBlock: "0", secondary: recent, primary: forgetful })).close();
  });

  it("does not start when its search for outflows would begin after a provider's last final block", async () => {
    // A contract created after the last block both call final: only the finalized head stops the search.
    const late = createdAt(101n);
    await expect(start({ fromBlock: "101", primary: late, secondary: late })).rejects.toThrow("The primary Ethereum provider has finalized block 100, and the search of 0x00000000000000000000000000000000000000AA's logs is set to start after it, at block 101");
    const behind = { ...createdAt(100n), getBlock: async () => ({ ...block, number: 99n }) } as unknown as typeof client;
    await expect(start({ fromBlock: "100", primary: createdAt(100n), secondary: behind })).rejects.toThrow("The secondary Ethereum provider has finalized block 99");
  });
});
