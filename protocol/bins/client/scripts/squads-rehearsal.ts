// Spec D8 rehearsal on devnet or a local validator: a Squads v4 multisig holds a program's upgrade
// authority, and an upgrade goes through a proposal, two approvals and the time lock.
//
//   BINS_KEYPAIR=<devnet key> BINS_RPC_URL=<url> npm run squads-rehearsal -- create [--time-lock 60]
//   BINS_KEYPAIR=<devnet key> BINS_RPC_URL=<url> npm run squads-rehearsal -- upgrade --program <id> --buffer <addr>
//   BINS_KEYPAIR=<devnet key> BINS_RPC_URL=<url> npm run squads-rehearsal -- finalize --program <id>
//
// `create` makes a 2-of-3 multisig with no config authority: the deploy key plus two rehearsal
// members whose keys are saved to ../target/squads-rehearsal-<cluster>.json (in production they
// would be separate people and devices). `upgrade` expects the program's upgrade authority and the
// buffer's authority to be already set to the multisig's vault (`solana program
// set-upgrade-authority ... --skip-new-upgrade-authority-signer-check` and `set-buffer-authority`).
// It proposes the loader's Upgrade instruction, approves it twice, shows that execution is refused
// while the time lock runs, waits it out and executes. `finalize` does the same with the loader's
// SetAuthority instruction and no new authority: the program becomes immutable, for good (D8
// stage 3). Refuses mainnet and ~/.config/solana/id.json.

import * as squads from "@sqds/multisig";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
  TransactionMessage,
} from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { MAINNET_GENESIS_HASH, sendIxs, throttledConnection } from "../src/bins.js";
import { upgradeAuthority } from "./check-upgrade-authority.js";

const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

interface State {
  members: number[][];
  createKey?: number[];
  multisig?: string;
}

async function main() {
  const command = process.argv[2];
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to the devnet key.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const connection = throttledConnection(RPC_URL, RPC_URL.includes("127.0.0.1") ? 0 : 300);
  if ((await connection.getGenesisHash()) === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const cluster = RPC_URL.includes("devnet") ? "devnet" : "localnet";
  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));

  const stateFile = new URL(`../../target/squads-rehearsal-${cluster}.json`, import.meta.url);
  const state: State = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { members: [] };
  const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
  while (state.members.length < 2) state.members.push(Array.from(Keypair.generate().secretKey));
  save();
  const [memberB, memberC] = state.members.map((m) => Keypair.fromSecretKey(Uint8Array.from(m)));

  if (command === "create") {
    if (state.multisig) {
      console.log(`multisig already created: ${state.multisig}`);
      return;
    }
    const timeLock = Number(arg("time-lock") ?? 60);
    const createKey = Keypair.generate();
    state.createKey = Array.from(createKey.secretKey);
    save();
    const [multisigPda] = squads.getMultisigPda({ createKey: createKey.publicKey });
    const [programConfig] = squads.getProgramConfigPda({});
    const config = await squads.accounts.ProgramConfig.fromAccountAddress(connection, programConfig);
    console.log(`Squads creation fee ${Number(config.multisigCreationFee) / LAMPORTS_PER_SOL} SOL`);
    const all = squads.types.Permissions.all();
    const create = squads.instructions.multisigCreateV2({
      treasury: config.treasury,
      creator: admin.publicKey,
      multisigPda,
      configAuthority: null, // autonomous: settings change only through time-locked proposals
      threshold: 2,
      members: [admin.publicKey, memberB.publicKey, memberC.publicKey].map((key) => ({ key, permissions: all })),
      timeLock,
      createKey: createKey.publicKey,
      rentCollector: null,
    });
    const [vault] = squads.getVaultPda({ multisigPda, index: 0 });
    // A little SOL for the vault, which is the payer of the transactions it executes.
    const fund = SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: vault, lamports: 0.01 * LAMPORTS_PER_SOL });
    const signature = await sendIxs(connection, [create, fund], [admin, createKey]);
    state.multisig = multisigPda.toBase58();
    save();
    console.log(`created multisig ${multisigPda.toBase58()} (2 of 3, time lock ${timeLock} s): ${signature}`);
    console.log(`vault 0, the upgrade authority to set: ${vault.toBase58()}`);
    return;
  }

  const multisigPda = new PublicKey(state.multisig ?? fail("Run `create` first."));
  const [vault] = squads.getVaultPda({ multisigPda, index: 0 });
  const program = new PublicKey(arg("program") ?? fail("Pass --program."));
  const programData = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER)[0];
  const authority = await upgradeAuthority(connection, program);
  if (!authority?.equals(vault)) fail(`the program's upgrade authority is ${authority?.toBase58()}, not the vault`);

  // Proposes `instruction` for vault 0, approves it with two members, shows that it cannot run
  // while the time lock runs, waits it out and executes it.
  const throughMultisig = async (instruction: TransactionInstruction, what: string) => {
    const multisig = await squads.accounts.Multisig.fromAccountAddress(connection, multisigPda);
    const transactionIndex = BigInt(multisig.transactionIndex.toString()) + 1n;
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const propose = await sendIxs(
      connection,
      [
        squads.instructions.vaultTransactionCreate({
          multisigPda,
          transactionIndex,
          creator: admin.publicKey,
          vaultIndex: 0,
          ephemeralSigners: 0,
          transactionMessage: new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: [instruction] }),
          memo: what,
        }),
        squads.instructions.proposalCreate({ multisigPda, creator: admin.publicKey, transactionIndex }),
      ],
      [admin],
    );
    console.log(`proposal ${transactionIndex}: ${what}: ${propose}`);
    const approve = (member: Keypair) =>
      sendIxs(connection, [squads.instructions.proposalApprove({ multisigPda, transactionIndex, member: member.publicKey })], [admin, member]);
    console.log(`approved by the deploy key: ${await approve(admin)}`);
    console.log(`approved by member B:       ${await approve(memberB)}`);

    const execute = async () => {
      const { instruction: ix } = await squads.instructions.vaultTransactionExecute({
        connection,
        multisigPda,
        transactionIndex,
        member: admin.publicKey,
      });
      return sendIxs(connection, [ix], [admin]);
    };
    // Executing before the time lock has run must fail.
    const early = await execute().then(
      (sig) => fail(`executed before the time lock ran out: ${sig}`),
      (e: Error) => e.message,
    );
    const refusedForTimeLock = /TimeLockNotReleased|0x1785|6021/.test(early);
    console.log(`execution right after approval: refused${refusedForTimeLock ? " (TimeLockNotReleased)" : `: ${early.slice(0, 200)}`}`);
    if (!refusedForTimeLock) fail("the early execution failed for another reason than the time lock");

    const waitSeconds = multisig.timeLock + 10;
    console.log(`waiting ${waitSeconds} s for the time lock`);
    await sleep(waitSeconds * 1000);
    let signature: string | undefined;
    for (let attempt = 0; attempt < 6 && !signature; attempt++) {
      signature = await execute().catch(async (e: Error) => {
        if (!/TimeLockNotReleased|0x1785/.test(e.message)) throw e;
        await sleep(10_000); // cluster time can trail wall time
        return undefined;
      });
    }
    console.log(`executed: ${signature ?? fail("time lock still not released")}`);
  };

  if (command === "finalize") {
    // Irreversible, and other programs may answer to the same vault: the ID must be repeated.
    if (arg("confirm-immutable") !== program.toBase58()) {
      fail(`Making ${program.toBase58()} immutable cannot be undone. Repeat its ID with --confirm-immutable.`);
    }
    // UpgradeableLoaderInstruction::SetAuthority with no new authority: immutable for good.
    const finalize = new TransactionInstruction({
      programId: UPGRADEABLE_LOADER,
      keys: [
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([4, 0, 0, 0]),
    });
    await throughMultisig(finalize, `make ${program.toBase58()} immutable`);
    const after = await upgradeAuthority(connection, program);
    console.log(after ? `FAIL: the upgrade authority is still ${after.toBase58()}` : "the program has no upgrade authority: immutable");
    if (after) process.exit(1);
    return;
  }

  if (command === "upgrade") {
    const buffer = new PublicKey(arg("buffer") ?? fail("Pass --buffer."));
    const spill = new PublicKey(arg("spill") ?? admin.publicKey.toBase58());

    // The buffer must answer to the vault too.
    const bufferData = (await connection.getAccountInfo(buffer, "confirmed"))?.data ?? fail("buffer not found");
    // UpgradeableLoaderState::Buffer { authority_address: Option<Pubkey> }: tag 1, option, key.
    if (bufferData.readUInt32LE(0) !== 1 || bufferData[4] !== 1 || !new PublicKey(bufferData.subarray(5, 37)).equals(vault)) {
      fail("the buffer's authority is not the vault");
    }
    const upgrade = new TransactionInstruction({
      programId: UPGRADEABLE_LOADER,
      keys: [
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: program, isSigner: false, isWritable: true },
        { pubkey: buffer, isSigner: false, isWritable: true },
        { pubkey: spill, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: vault, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([3, 0, 0, 0]), // UpgradeableLoaderInstruction::Upgrade
    });

    await throughMultisig(upgrade, `upgrade ${program.toBase58()} from buffer ${buffer.toBase58()}`);
    return;
  }

  fail("Usage: squads-rehearsal create [--time-lock s] | upgrade --program <id> --buffer <addr> [--spill <addr>] | finalize --program <id>");
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
