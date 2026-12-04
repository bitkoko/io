// The attester service (GATEWAY-SPEC §4, §13) on the two-chain test bed. Three attesters, each its own HTTP service
// with its own key file, reviewed list and logs; the client collects their signatures, and a retirement on anvil
// becomes a successor on Solana with nothing in between but the services and the Gateway.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchAsset, mplCore } from "@metaplex-foundation/mpl-core";
import { publicKey as umiKey } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, PublicKey } from "@solana/web3.js";
import { bytesToHex, hexToBytes, type Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signStatement } from "@/migration/attester";
import { collectStatement, readyAttesters, statementFromWire, statementToWire, type GatewayExpectation } from "@/migration/attester-api";
import { balanceStatementDigest, type SourceToken } from "@/migration/gateway-encoding";
import { parseConfig, startAttester, writeKeyFile, type RunningAttester } from "../attester/service";
import { CHAIN_ID, client, creator, deploy, deployer, ERC721, finalize, holder, outsider, read, REGISTRY, send, STOREFRONT, storefrontId, TEMPLATE_URI } from "./evm";
import { addMetadataSet, addSource, at, attesterKeys, claim, connection, createRoute, ensureGateway, KIND, piece, program, retirementAddress, type MetadataSet, type Route } from "./gateway";

const umi = createUmi(process.env.GATEWAY_TEST_SOLANA_RPC!, "confirmed").use(mplCore());
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DEAD = ["http://127.0.0.1:1", "http://127.0.0.1:2"];
const recipient = () => Keypair.generate().publicKey;

let dir: string;
let erc721: Address;
let storefront: Address;
let r721: Route;
let set721: MetadataSet;
let rStore: Route;
let gateway: GatewayExpectation;
let genesisHash: string;
const attesters: RunningAttester[] = [];
const urls = () => attesters.map((a) => a.url);
const quiet = { log: () => {} };

/** One attester's config, as its JSON file would hold it. */
const configJson = (i: number | string, overrides: Record<string, unknown> = {}) => ({
  listen: { host: "127.0.0.1", port: 0 },
  keyFile: join(dir, `key-${i}.json`),
  dataDir: join(dir, `data-${i}`),
  ethereum: { chainId: CHAIN_ID.toString(), primaryRpc: process.env.GATEWAY_TEST_RPC!, secondaryRpc: process.env.GATEWAY_TEST_RPC! },
  gateway: { programId: program.programId.toBase58(), genesisHash },
  sources: [
    { contract: erc721, standard: "ERC-721" },
    { contract: storefront, standard: "ERC-1155" },
  ],
  ...overrides,
});

beforeAll(async () => {
  await ensureGateway();
  genesisHash = await connection.getGenesisHash();
  dir = mkdtempSync(join(tmpdir(), "bitkoko-attesters-"));
  const registry = await deploy(REGISTRY);
  [erc721, storefront] = [await deploy(ERC721), await deploy(STOREFRONT, ["Test Storefront", "TSTORE", registry, TEMPLATE_URI])];
  await addSource(erc721, KIND.erc721);
  await addSource(storefront, KIND.creatorEncoded);
  r721 = await createRoute({ contract: erc721, kind: KIND.erc721, creator, withAdmin: true });
  set721 = await addMetadataSet(r721, [101n, 102n, 103n].map((id) => piece(id, `Service piece ${id}`)));
  rStore = await createRoute({ contract: storefront, kind: KIND.creatorEncoded, creator });

  // Each attester's key is its own file, owner-readable only: the same keys as the Gateway's test attester set.
  for (const i of [0, 1, 2]) {
    writeKeyFile(join(dir, `key-${i}.json`), attesterKeys[i]);
    attesters.push(await startAttester(parseConfig(configJson(i)), quiet));
  }
  const config = await program.account.config.fetch(at.config);
  gateway = {
    programId: program.programId,
    genesisHash: new PublicKey(genesisHash).toBytes(),
    chainId: CHAIN_ID,
    attesters: config.attesters.map((a) => Uint8Array.from(a)),
    threshold: config.threshold,
  };
}, 300_000);

afterAll(async () => {
  await Promise.all(attesters.map((a) => a.close()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function retire721(tokenId: bigint, to: PublicKey) {
  const retirement = retirementAddress(r721, to, tokenId);
  await send(holder, erc721, ERC721.abi, "mint", [holder.address, tokenId]);
  await send(holder, erc721, ERC721.abi, "safeTransferFrom", [holder.address, retirement, tokenId]);
  await finalize();
  return retirement;
}

const source721 = (tokenId: bigint): SourceToken => ({ chainId: CHAIN_ID, contract: erc721, standard: "ERC-721", tokenId });

async function post(url: string, body: string, path = "/v1/statements") {
  const response = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe("a migration through the attesters' services", () => {
  it("three services sign the retirement, and the Gateway mints the successor from their signatures", async () => {
    const to = recipient();
    const retirement = await retire721(101n, to);
    const result = await collectStatement(urls(), gateway, { route: r721.route, recipient: to, source: source721(101n) });
    if (!result.ok) throw new Error(result.reason);
    expect(result.signatures).toHaveLength(3);
    expect(result.statement).toMatchObject({ holder: retirement, quantity: 1n, tokenId: 101n });
    expect(result.outcomes.every((o) => o.ok)).toBe(true);

    await claim({ route: r721, recipient: to, statement: result.statement, signatures: result.signatures, piece: piece(101n, "Service piece 101"), set: set721 });
    const asset = await fetchAsset(umi, umiKey(at.successor(retirement, 1n).toBase58()));
    expect(asset.owner).toBe(to.toBase58());

    // Each service logged what it signed, in its own data directory.
    const digest = balanceStatementDigest(result.statement);
    for (const i of [0, 1, 2]) {
      const lines = readFileSync(join(dir, `data-${i}`, "signatures.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { digest: string; recipient: string });
      expect(lines.some((l) => l.digest === digest && l.recipient === to.toBase58())).toBe(true);
    }
  });

  it("two of three suffice when one is down; with two down there is nothing to record", async () => {
    const to = recipient();
    await retire721(102n, to);
    const request = { route: r721.route, recipient: to, source: source721(102n) };
    const oneDown = await collectStatement([urls()[0], DEAD[0], urls()[2]], gateway, request);
    if (!oneDown.ok) throw new Error(oneDown.reason);
    expect(oneDown.signatures).toHaveLength(2);
    expect(oneDown.outcomes[1]).toMatchObject({ ok: false });

    const twoDown = await collectStatement([urls()[0], ...DEAD], gateway, request);
    expect(twoDown).toMatchObject({ ok: false, incident: false });
    expect(!twoDown.ok && twoDown.reason).toContain("1 of 3 attesters are reachable");
  });

  it("the client counts only attesters of this Gateway's set, serving this Gateway, each once", async () => {
    writeKeyFile(join(dir, "key-stranger.json"));
    writeKeyFile(join(dir, "key-devnet.json"), attesterKeys[1]);
    const stranger = await startAttester(parseConfig(configJson("stranger")), quiet);
    const devnet = await startAttester(parseConfig(configJson("devnet", { gateway: { programId: program.programId.toBase58(), genesisHash: DEVNET_GENESIS } })), quiet);
    try {
      const to = recipient();
      await retire721(103n, to);
      const request = { route: r721.route, recipient: to, source: source721(103n) };
      const result = await collectStatement([stranger.url, devnet.url, urls()[0], urls()[0]], gateway, request);
      expect(result.ok).toBe(false);
      expect(result.outcomes.map((o) => (o.ok ? "ok" : o.reason))).toEqual([
        expect.stringContaining("not in the Gateway's attester set"),
        expect.stringContaining("another Solana cluster"),
        "Ready, but not asked: too few attesters are.",
        expect.stringContaining("The same attester as"),
      ]);
      expect(!result.ok && result.reason).toContain("1 of 4 attesters are reachable and configured for this Gateway; the Gateway needs 2");
    } finally {
      await Promise.all([stranger.close(), devnet.close()]);
    }
  });
});

describe("what a service refuses", () => {
  it("anything malformed, any holder named by the client, any other purpose or chain, and unreviewed contracts", async () => {
    const [url] = urls();
    const valid = { purpose: "migrate", target: r721.route.toBase58(), recipient: recipient().toBase58(), chainId: CHAIN_ID.toString(), contract: erc721, tokenId: "104" };
    expect((await post(url, "{not json")).status).toBe(400);
    expect((await post(url, JSON.stringify({ ...valid, pad: "x".repeat(5000) }))).status).toBe(413);
    expect(await post(url, JSON.stringify({ ...valid, holder: outsider.address }))).toMatchObject({ status: 400, json: { error: "Unknown field: holder." } });
    expect((await post(url, JSON.stringify({ ...valid, purpose: "reward" }))).status).toBe(400);
    expect((await post(url, JSON.stringify({ ...valid, tokenId: "-1" }))).status).toBe(400);
    expect((await post(url, JSON.stringify({ ...valid, chainId: "1" }))).json.refused).toContain("reads chain 31337");
    const unreviewed = await deploy(ERC721);
    expect(await post(url, JSON.stringify({ ...valid, contract: unreviewed }))).toMatchObject({ status: 422, json: { refused: expect.stringContaining("not on this attester's reviewed list") } });
    expect((await fetch(`${url}/v1/nothing`)).status).toBe(404);
    const preflight = await fetch(`${url}/v1/statements`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("a retirement that has not arrived, or a block that is not final", async () => {
    const [url] = urls();
    const valid = { purpose: "migrate", target: r721.route.toBase58(), recipient: recipient().toBase58(), chainId: CHAIN_ID.toString(), contract: erc721, tokenId: "104" };
    expect((await post(url, JSON.stringify(valid))).json.refused).toContain("Nothing has arrived");
    const head = await client.getBlockNumber({ cacheTime: 0 });
    expect((await post(url, JSON.stringify({ ...valid, block: head.toString() }))).json.refused).toContain("not final");
  });
});

describe("the outflow rule, run by the services", () => {
  it("records an incident that survives a restart, and the client stops the claim", async () => {
    const to = recipient();
    const id = storefrontId(creator.address, 501n, 1n);
    const source: SourceToken = { chainId: CHAIN_ID, contract: storefront, standard: "ERC-1155", tokenId: id };
    const retirement = retirementAddress(rStore, to, id);
    await send(creator, storefront, STOREFRONT.abi, "safeTransferFrom", [creator.address, retirement, id, 1n, "0x"]);
    await finalize();
    const request = { route: rStore.route, recipient: to, source };
    expect((await collectStatement(urls(), gateway, request)).ok).toBe(true);

    // The Storefront's owner (OpenSea's Safe, on mainnet) can approve a shared proxy for every holder (step 5ai).
    await send(deployer, storefront, STOREFRONT.abi, "addSharedProxyAddress", [outsider.address]);
    try {
      await send(outsider, storefront, STOREFRONT.abi, "safeTransferFrom", [retirement, outsider.address, id, 1n, "0x"]);
      await finalize();
      expect(await read<bigint>(storefront, STOREFRONT.abi, "balanceOf", [retirement, id])).toBe(0n);

      const stopped = await collectStatement(urls(), gateway, request);
      expect(stopped).toMatchObject({ ok: false, incident: true });
      const listed = (await (await fetch(`${urls()[0]}/v1/incidents`)).json()) as { incidents: { holder: string }[] };
      expect(listed.incidents.map((i) => i.holder)).toContain(retirement);

      // Restarted from its data directory, the service refuses from its record, before reading Ethereum again.
      await attesters[0].close();
      attesters[0] = await startAttester(parseConfig(configJson(0)), quiet);
      const health = (await (await fetch(`${urls()[0]}/v1/health`)).json()) as { incidents: number };
      expect(health.incidents).toBe(1);
      const again = await post(urls()[0], JSON.stringify({ purpose: "migrate", target: rStore.route.toBase58(), recipient: to.toBase58(), chainId: CHAIN_ID.toString(), contract: storefront, tokenId: id.toString() }));
      expect(again).toMatchObject({ status: 422, json: { incident: true, refused: expect.stringContaining("An incident is recorded") } });
    } finally {
      await send(deployer, storefront, STOREFRONT.abi, "removeSharedProxyAddress", [outsider.address]);
    }
  });
});

describe("the client checks every answer", () => {
  /** A fetch that rewrites one attester's statement answer, as a faulty or compromised attester would send it. */
  const rewriting = (target: string, rewrite: (answer: Record<string, unknown>) => { status: number; json: unknown }): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      const url = String(input);
      if (!url.startsWith(target) || !url.endsWith("/v1/statements") || response.status !== 200) return response;
      const { status, json } = rewrite((await response.json()) as Record<string, unknown>);
      return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

  it("drops an altered answer, stops on a conflicting signed one, and stops on any incident", async () => {
    const to = recipient();
    const tokenId = 105n;
    await send(holder, erc721, ERC721.abi, "mint", [holder.address, tokenId]);
    await send(holder, erc721, ERC721.abi, "safeTransferFrom", [holder.address, retirementAddress(r721, to, tokenId), tokenId]);
    await finalize();
    const request = { route: r721.route, recipient: to, source: source721(tokenId) };
    const third = urls()[2];

    // The quantity changed after signing: that signature does not verify, and the other two still suffice.
    const altered = await collectStatement(urls(), gateway, request, {
      fetch: rewriting(third, (a) => ({ status: 200, json: { ...a, statement: { ...(a.statement as object), quantity: "2" } } })),
    });
    if (!altered.ok) throw new Error(altered.reason);
    expect(altered.signatures).toHaveLength(2);
    expect(altered.outcomes[2]).toMatchObject({ ok: false, reason: "Its signature does not verify." });

    // A configured attester validly signs a different statement about the same block: nothing is claimed.
    const conflicting = await collectStatement(urls(), gateway, request, {
      fetch: rewriting(third, (a) => {
        const statement = { ...statementFromWire(a.statement), quantity: 2n };
        const { signature } = signStatement(statement, attesterKeys[2]);
        return { status: 200, json: { ...a, statement: statementToWire(statement), digest: balanceStatementDigest(statement), signature: bytesToHex(signature) } };
      }),
    });
    expect(conflicting).toMatchObject({ ok: false, incident: false });
    expect(!conflicting.ok && conflicting.reason).toContain("different statements");

    // A signed statement about another address (say, a wallet with a key) is not this retirement's.
    const otherHolder = await collectStatement(urls(), gateway, request, {
      fetch: rewriting(third, (a) => {
        const statement = { ...statementFromWire(a.statement), holder: outsider.address };
        return { status: 200, json: { ...a, statement: statementToWire(statement), signature: bytesToHex(signStatement(statement, attesterKeys[2]).signature) } };
      }),
    });
    expect(otherHolder.ok).toBe(true);
    expect(otherHolder.outcomes[2]).toMatchObject({ ok: false, reason: expect.stringContaining("another token or address") });

    // One attester reporting an incident stops the claim, though two others signed.
    const incident = await collectStatement(urls(), gateway, request, { fetch: rewriting(third, () => ({ status: 422, json: { refused: "outflow", incident: true } })) });
    expect(incident).toMatchObject({ ok: false, incident: true });

    // A signature by a key outside the set never counts, even over the right statement.
    const stranger = ed25519.utils.randomPrivateKey();
    const strangerSigned = await collectStatement(urls(), gateway, request, {
      fetch: rewriting(third, (a) => ({ status: 200, json: { ...a, signature: bytesToHex(ed25519.sign(hexToBytes(a.digest as `0x${string}`), stranger)) } })),
    });
    expect(strangerSigned.ok && strangerSigned.signatures).toHaveLength(2);
  });
});

describe("the command line", () => {
  // The bundle, as an attester's host runs it (protocol/gateway/attester/README.md).
  beforeAll(() => void execFileSync("npm", ["run", "-s", "attester:bundle"], { stdio: ["ignore", "ignore", "inherit"] }));
  const cli = (args: string[]) => spawn(process.execPath, ["dist-attester/attester.mjs", ...args]);

  async function run(args: string[], until?: RegExp): Promise<{ code: number | null; out: string; kill: () => void }> {
    const child = cli(args);
    let out = "";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The command line did not finish: ${out}`)), 30_000);
      const collect = (chunk: Buffer) => {
        out += chunk.toString();
        if (until?.test(out)) {
          clearTimeout(timer);
          resolve({ code: null, out, kill: () => child.kill("SIGTERM") });
        }
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, out, kill: () => {} });
      });
    });
  }

  it("is healthy only while both its providers can make the search a statement needs", async () => {
    // Found on Sepolia (2026-12-03): a public provider had dropped its old logs, every health check passed, and nothing could be signed.
    let pruned = true;
    const getLogs = ((args: Parameters<typeof client.getLogs>[0]) =>
      pruned ? Promise.reject(Object.assign(new Error("RPC Request failed."), { details: "pruned history unavailable" })) : client.getLogs(args)) as typeof client.getLogs;
    const clients = { primary: client, secondary: { ...client, getLogs } };
    const start = () => startAttester(parseConfig(configJson(1, { dataDir: join(dir, "data-pruned") })), { ...quiet, clients, lookStandsMs: 0 });
    await expect(start()).rejects.toThrow("secondary Ethereum provider could not search");

    pruned = false;
    const attester = await start();
    try {
      expect((await readyAttesters([attester.url], gateway)).usable).toHaveLength(1);
      pruned = true;
      const { usable, outcomes } = await readyAttesters([attester.url], gateway);
      expect(usable).toHaveLength(0);
      expect(outcomes[0]).toMatchObject({ ok: false, reason: expect.stringMatching(/answered 503: The secondary Ethereum provider could not search 0x\w+'s logs from block 0/) });
    } finally {
      await attester.close();
    }
  });

  it("serves the same API from a config file, and refuses a key file others can read", async () => {
    const config = configJson("cli", { keyFile: "key-cli.json", dataDir: "data-cli" });
    const configFile = join(dir, "cli.json");
    writeFileSync(configFile, JSON.stringify(config));
    const keygen = await run(["keygen", join(dir, "key-cli.json")]);
    expect(keygen.code).toBe(0);
    expect(keygen.out).toMatch(/Public key, for the Gateway's attester set: \w{32,44}/);
    // The secret key is never printed, as the numbers in its file or as hex.
    const secret = Uint8Array.from(JSON.parse(readFileSync(join(dir, "key-cli.json"), "utf8")) as number[]);
    expect(secret).toHaveLength(64);
    expect(keygen.out.replace(/\s/g, "")).not.toContain(secret.slice(0, 4).join(","));
    expect(keygen.out).not.toContain(bytesToHex(secret.slice(0, 4)).slice(2));

    const served = await run(["serve", configFile], /"listening"/);
    try {
      const { listening, publicKey } = JSON.parse(served.out.split("\n").find((l) => l.includes('"listening"'))!) as { listening: string; publicKey: string };
      const health = (await (await fetch(`${listening}/v1/health`)).json()) as { api: string; publicKey: string; providersDistinct: boolean };
      expect(health).toMatchObject({ api: "bitkoko-attester-v1", publicKey, providersDistinct: false });
    } finally {
      served.kill();
    }

    chmodSync(join(dir, "key-cli.json"), 0o644);
    const refused = await run(["serve", configFile]);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("can be read by others");
  }, 90_000);
});
