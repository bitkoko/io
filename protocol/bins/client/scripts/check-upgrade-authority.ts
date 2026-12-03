// Spec D8 check: is a program's upgrade authority what the policy says it is? Read-only.
//
//   BINS_RPC_URL=<url> npm run check-upgrade-authority -- [--program <id>] \
//     --multisig <squads multisig> [--threshold 2] [--time-lock <seconds>] [--members a,b,c] \
//     [--admin-multisig <squads multisig>]
//   BINS_RPC_URL=<url> npm run check-upgrade-authority -- [--program <id>] --immutable
//
// With --multisig: the upgrade authority must be that Squads v4 multisig's vault 0, the multisig
// must have no config authority (so its own settings change only through time-locked proposals),
// and its threshold, time lock and members must match when given. With --immutable: the program
// must have no upgrade authority. Either way, once the config exists its admin must not be the
// upgrade authority (D8; since step 5v init_config refuses it too, but the upgrade authority can be
// moved later), and with --admin-multisig it must be that other multisig's vault 0. Different
// addresses alone are not independent control: with both multisigs given, members that sit on both
// and could meet either threshold on their own fail the check, and any shared member is reported.
// Exits non-zero on any mismatch.
// --program defaults to the IDL's.

import * as squads from "@sqds/multisig";
import { Connection, PublicKey } from "@solana/web3.js";
import { PROGRAM_ID } from "../src/bins.js";

const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** The upgrade authority of an upgradeable program, or null if it has none. */
export async function upgradeAuthority(connection: Connection, program: PublicKey): Promise<PublicKey | null> {
  const programAccount = await connection.getAccountInfo(program, "confirmed");
  if (!programAccount?.owner.equals(UPGRADEABLE_LOADER)) throw new Error(`${program.toBase58()} is not an upgradeable program`);
  // UpgradeableLoaderState::Program { programdata_address }: 4-byte tag 2, then the address.
  const programData = new PublicKey(programAccount.data.subarray(4, 36));
  const data = (await connection.getAccountInfo(programData, "confirmed"))?.data;
  // UpgradeableLoaderState::ProgramData { slot, upgrade_authority_address: Option<Pubkey> }:
  // 4-byte tag 3, 8-byte slot, 1-byte option tag, then the authority.
  if (!data || data.readUInt32LE(0) !== 3) throw new Error(`unexpected program data at ${programData.toBase58()}`);
  return data[12] === 1 ? new PublicKey(data.subarray(13, 45)) : null;
}

async function main() {
  const connection = new Connection(RPC_URL, "confirmed");
  const program = new PublicKey(arg("program") ?? PROGRAM_ID.toBase58());
  const authority = await upgradeAuthority(connection, program);
  console.log(`program          ${program.toBase58()}`);
  console.log(`upgrade authority ${authority?.toBase58() ?? "none (immutable)"}`);
  const problems: string[] = [];

  if (process.argv.includes("--immutable")) {
    if (authority) problems.push("expected no upgrade authority");
  } else {
    const multisigArg = arg("multisig");
    if (!multisigArg) throw new Error("Pass --multisig <address> or --immutable.");
    const multisigPda = new PublicKey(multisigArg);
    const [vault] = squads.getVaultPda({ multisigPda, index: 0 });
    const multisig = await squads.accounts.Multisig.fromAccountAddress(connection, multisigPda);
    const members = multisig.members.map((m) => m.key.toBase58()).sort();
    console.log(`multisig          ${multisigPda.toBase58()}, vault 0 ${vault.toBase58()}`);
    console.log(`threshold ${multisig.threshold} of ${members.length}, time lock ${multisig.timeLock} s, config authority ${multisig.configAuthority.toBase58()}`);
    if (!authority?.equals(vault)) problems.push(`upgrade authority is not the multisig's vault ${vault.toBase58()}`);
    if (!multisig.configAuthority.equals(PublicKey.default)) {
      problems.push("the multisig has a config authority, so its settings can change without a time-locked proposal");
    }
    const threshold = arg("threshold");
    if (threshold && multisig.threshold !== Number(threshold)) problems.push(`threshold ${multisig.threshold}, expected ${threshold}`);
    const timeLock = arg("time-lock");
    if (timeLock && multisig.timeLock !== Number(timeLock)) problems.push(`time lock ${multisig.timeLock} s, expected ${timeLock} s`);
    const expectedMembers = arg("members")?.split(",").map((m) => new PublicKey(m).toBase58()).sort();
    if (expectedMembers && expectedMembers.join() !== members.join()) problems.push(`members ${members.join(", ")}`);
  }

  // D8, a checked deployment requirement: the config admin is a separate key from the upgrade
  // authority. Config: 8-byte discriminator, then the admin.
  const [config] = PublicKey.findProgramAddressSync([Buffer.from("bins-v1"), Buffer.from("config")], program);
  const configData = (await connection.getAccountInfo(config, "confirmed"))?.data;
  const adminMultisig = arg("admin-multisig");
  if (!configData) {
    console.log("config           not initialized yet");
    if (adminMultisig) problems.push("the config is not initialized, so its admin cannot be checked");
  } else {
    const admin = new PublicKey(configData.subarray(8, 40));
    console.log(`config admin     ${admin.toBase58()}`);
    if (authority?.equals(admin)) problems.push("the config admin is the upgrade authority; D8 keeps them separate");
    if (adminMultisig) {
      const adminMultisigPda = new PublicKey(adminMultisig);
      if (adminMultisigPda.equals(new PublicKey(arg("multisig") ?? PublicKey.default))) {
        problems.push("the admin multisig is the upgrade multisig");
      }
      const [adminVault] = squads.getVaultPda({ multisigPda: adminMultisigPda, index: 0 });
      if (!admin.equals(adminVault)) problems.push(`the config admin is not vault 0 ${adminVault.toBase58()} of the admin multisig`);
      const upgradeMultisigArg = arg("multisig");
      if (upgradeMultisigArg) {
        const [upgradeSide, adminSide] = await Promise.all(
          [upgradeMultisigArg, adminMultisig].map((m) => squads.accounts.Multisig.fromAccountAddress(connection, new PublicKey(m))),
        );
        const adminMembers = new Set(adminSide.members.map((m) => m.key.toBase58()));
        const shared = upgradeSide.members.map((m) => m.key.toBase58()).filter((k) => adminMembers.has(k));
        console.log(`shared members   ${shared.length} (upgrade threshold ${upgradeSide.threshold}, admin threshold ${adminSide.threshold})`);
        if (shared.length >= Math.min(upgradeSide.threshold, adminSide.threshold)) {
          problems.push(`${shared.length} member(s) sit on both multisigs and can meet a threshold on their own: ${shared.join(", ")}`);
        }
      }
    }
  }

  if (problems.length > 0) {
    for (const p of problems) console.error(`FAIL  ${p}`);
    process.exit(1);
  }
  console.log("PASS  the upgrade authority and the config admin match the policy");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
