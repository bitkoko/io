// Prepares the Gateway test bed: Foundry present, OpenZeppelin installed, the OpenSea Shared Storefront's verified
// source fetched from Blockscout and checked against its pinned hash, everything compiled. Idempotent.
// Run: npx vite-node protocol/gateway/test-bed/prepare.ts   (also run by the test bed's global setup)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ETH_DIR = join(process.cwd(), "protocol/gateway/eth");
export const GATEWAY_DIR = join(process.cwd(), "protocol/gateway/program");
export const GATEWAY_SO = join(GATEWAY_DIR, "target/deploy/bitkoko_gateway.so");
/** sha256 of the Storefront's verified source as Blockscout serves it (fetched 2026-11-17). */
export const STOREFRONT_SOURCE_SHA256 = "a5121a7d63b9c779f4ffdb4293d3650322b31f60034f46ac1023445cf4b7d922";
const STOREFRONT_SOURCE_URL = "https://eth.blockscout.com/api/v2/smart-contracts/0x495f947276749Ce646f68AC8c248420045cb7b5e";

export function foundryBin(name: "forge" | "anvil" | "cast"): string {
  const local = join(homedir(), ".foundry/bin", name);
  if (existsSync(local)) return local;
  try {
    return execFileSync("which", [name]).toString().trim();
  } catch {
    throw new Error(`${name} is not installed. Install Foundry: https://getfoundry.sh (foundryup).`);
  }
}

async function fetchStorefrontSource(): Promise<void> {
  const target = join(ETH_DIR, "vendor/AssetContractShared.sol");
  if (existsSync(target) && sha256(readFileSync(target)) === STOREFRONT_SOURCE_SHA256) return;
  const response = await fetch(STOREFRONT_SOURCE_URL);
  if (!response.ok) throw new Error(`Blockscout answered ${response.status} for the Storefront's source.`);
  const record = (await response.json()) as { source_code: string; additional_sources?: { source_code: string }[]; compiler_version: string };
  const source = record.source_code + (record.additional_sources ?? []).map((s) => s.source_code).join("");
  const digest = sha256(Buffer.from(source));
  if (digest !== STOREFRONT_SOURCE_SHA256) throw new Error(`The Storefront's verified source changed: sha256 ${digest}, pinned ${STOREFRONT_SOURCE_SHA256}.`);
  if (!record.compiler_version.startsWith("0.5.17")) throw new Error(`Unexpected compiler ${record.compiler_version}.`);
  mkdirSync(join(ETH_DIR, "vendor"), { recursive: true });
  writeFileSync(target, source);
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export function agaveBin(name: string): string {
  const dir = (process.env.AGAVE_BIN ?? "~/.local/share/solana/agave-v4.3.2/solana-release/bin").replace(/^~/, homedir());
  const path = join(dir, name);
  if (!existsSync(path)) throw new Error(`${name} not found in ${dir}. Install Agave 4.x or set AGAVE_BIN (see protocol/bins/README.md).`);
  return path;
}

/** Builds the Gateway program for SBPF v3 (as Bins is built, and as clusters now require), so the tests always run the current source. */
export function buildGateway(): void {
  execFileSync(agaveBin("cargo-build-sbf"), ["--arch", "v3", "--manifest-path", join(GATEWAY_DIR, "programs/bitkoko_gateway/Cargo.toml"), "--sbf-out-dir", join(GATEWAY_DIR, "target/deploy")], {
    cwd: GATEWAY_DIR,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

export async function setUpTestBed(): Promise<void> {
  const forge = foundryBin("forge");
  if (!existsSync(join(ETH_DIR, "lib/openzeppelin-contracts"))) {
    execFileSync(forge, ["install", "--no-git", "OpenZeppelin/openzeppelin-contracts@v5.1.0"], { cwd: ETH_DIR, stdio: "inherit" });
  }
  await fetchStorefrontSource();
  execFileSync(forge, ["build", "--quiet"], { cwd: ETH_DIR, stdio: "inherit" });
  execFileSync(forge, ["build", "--quiet"], { cwd: ETH_DIR, stdio: "inherit", env: { ...process.env, FOUNDRY_PROFILE: "storefront" } });
  buildGateway();
}
