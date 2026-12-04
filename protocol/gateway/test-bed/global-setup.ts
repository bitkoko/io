// The Gateway test bed's global setup: compile everything, start a fresh local anvil and a fresh local Solana
// validator, hand their URLs to the tests, and stop both afterwards.
// - anvil: `--slots-in-an-epoch 1` makes its "finalized" block trail the head by two blocks, so a test makes
//   something final by mining a few blocks.
// - solana-test-validator (Agave 4.x): runs Metaplex Core from the same pinned mainnet binary the Bins tests use
//   (protocol/bins/fixtures/mpl_core.so, hash-checked), on its own ports so a running localnet is not disturbed.
//   It also runs the Gateway, freshly built, as an upgradeable program whose upgrade authority is a key made for
//   this run only (written to a temporary folder, removed afterwards).
// A suite that needs more programs passes them to `startTestBed`.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { agaveBin, foundryBin, GATEWAY_SO, setUpTestBed } from "./setup";

const ANVIL_PORT = 18545;
const SOLANA_RPC_PORT = 18899;
export const CORE_PROGRAM_ID = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
const GATEWAY_PROGRAM_ID = JSON.parse(readFileSync(join(process.cwd(), "protocol/gateway/program/idl/bitkoko_gateway.json"), "utf8")).address as string;
const FIXTURES = join(process.cwd(), "protocol/bins/fixtures");
let anvil: ChildProcess | undefined;
let validator: ChildProcess | undefined;
let ledger: string | undefined;
let keys: string | undefined;

async function waitFor(url: string, method: string, what: string, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
      if (r.ok && !((await r.json()) as { error?: unknown }).error) return; // the validator answers with an error until it is healthy
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what} did not start at ${url}`);
}

/** A Metaplex program's mainnet binary from protocol/bins/fixtures, checked against its pinned hash. */
export function pinnedBinary(name: string): string {
  const so = join(FIXTURES, `${name}.so`);
  if (!existsSync(so)) throw new Error(`protocol/bins/fixtures/${name}.so is missing. Run protocol/bins/scripts/fetch-fixtures.sh.`);
  const pinned = readFileSync(join(FIXTURES, `${name}.sha256`), "utf8").trim().split(/\s+/)[0];
  const actual = createHash("sha256").update(readFileSync(so)).digest("hex");
  if (actual !== pinned) throw new Error(`${name}.so does not match its pinned hash (${actual}, pinned ${pinned}).`);
  return so;
}

/** Another program for the validator. Upgradeable, as on a real cluster, where its executable can be measured. */
export interface ExtraProgram {
  id: string;
  so: string;
  upgradeable: boolean;
}

export async function startTestBed(extra: ExtraProgram[] = []) {
  await setUpTestBed();
  const core = pinnedBinary("mpl_core");

  anvil = spawn(foundryBin("anvil"), ["--port", String(ANVIL_PORT), "--slots-in-an-epoch", "1", "--silent"], { stdio: "ignore" });
  ledger = mkdtempSync(join(tmpdir(), "gateway-test-ledger-"));
  const upgradeAuthority = Keypair.generate();
  keys = mkdtempSync(join(tmpdir(), "gateway-test-keys-")); // not in the ledger folder, which the validator resets
  const upgradeAuthorityPath = join(keys, "upgrade-authority.json");
  writeFileSync(upgradeAuthorityPath, JSON.stringify(Array.from(upgradeAuthority.secretKey)), { mode: 0o600 });
  validator = spawn(
    agaveBin("solana-test-validator"),
    [
      "--reset", "--quiet", "--ledger", ledger,
      "--bind-address", "127.0.0.1",
      "--rpc-port", String(SOLANA_RPC_PORT),
      "--faucet-port", "19900",
      "--gossip-port", "18001",
      "--dynamic-port-range", "18002-18030",
      "--bpf-program", CORE_PROGRAM_ID, core,
      "--upgradeable-program", GATEWAY_PROGRAM_ID, GATEWAY_SO, upgradeAuthority.publicKey.toBase58(),
      ...extra.flatMap(({ id, so, upgradeable }) => (upgradeable ? ["--upgradeable-program", id, so, upgradeAuthority.publicKey.toBase58()] : ["--bpf-program", id, so])),
    ],
    { stdio: "ignore" },
  );

  const anvilUrl = `http://127.0.0.1:${ANVIL_PORT}`;
  const solanaUrl = `http://127.0.0.1:${SOLANA_RPC_PORT}`;
  await waitFor(anvilUrl, "eth_chainId", "anvil");
  await waitFor(solanaUrl, "getHealth", "solana-test-validator", 300);
  process.env.GATEWAY_TEST_RPC = anvilUrl;
  process.env.GATEWAY_TEST_SOLANA_RPC = solanaUrl;
  process.env.GATEWAY_TEST_UPGRADE_AUTHORITY = upgradeAuthorityPath;
}

export const setup = () => startTestBed();

export async function teardown() {
  anvil?.kill();
  validator?.kill();
  if (ledger) rmSync(ledger, { recursive: true, force: true });
  if (keys) rmSync(keys, { recursive: true, force: true });
}
