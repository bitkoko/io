// Spec §2 (trust) and D8: `init_config` through the actual Squads signing path. On a fresh local
// validator (scripts/localnet-squads-init.sh) where the deploy key holds the program's upgrade
// authority, this script:
//   1. creates a 2-of-3 Squads v4 multisig with a time lock and hands it the upgrade authority,
//   2. shows that neither the deploy key nor a stranger can initialize any more,
//   3. proposes `init_config` for the multisig's vault, naming a separate admin key, approves it
//      twice, shows that execution waits for the time lock, and executes it,
//   4. checks the config and that the named admin, not the vault, runs the deployment.
//
//   BINS_KEYPAIR=<deploy key> BINS_RPC_URL=<url> npm run squads-init -- [--time-lock 5]
//
// Writes a run record to ../runs/squads-init-<cluster>-<time>.json. Refuses mainnet and
// ~/.config/solana/id.json. The rehearsal members' keys are generated and thrown away.

import * as squads from "@sqds/multisig";
import { createMint } from "@solana/spl-token";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BinsClient, MAINNET_GENESIS_HASH, PROGRAM_ID, UPGRADEABLE_LOADER_ID, sendIxs, throttledConnection } from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";
import { upgradeAuthority } from "./check-upgrade-authority.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "http://127.0.0.1:8899";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: { check: string; ok: boolean; detail: string }[] = [];
const signatures: Record<string, string> = {};

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function check(name: string, ok: boolean, detail = "") {
  results.push({ check: name, ok, detail });
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) fail(name);
}
function record(label: string, signature: string) {
  signatures[label] = signature;
  console.log(`${label.padEnd(46)} ${signature}`);
}

/** Simulates `ix` signed by `signer` and returns the program logs and error, if any. */
async function simulate(connection: Connection, ix: TransactionInstruction, signer: Keypair) {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const tx = new VersionedTransaction(
    new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash, instructions: [ix] }).compileToV0Message(),
  );
  tx.sign([signer]);
  const { value } = await connection.simulateTransaction(tx, { sigVerify: true });
  return { err: value.err, logs: (value.logs ?? []).join("\n") };
}

async function main() {
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to the deploy key.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const connection = throttledConnection(RPC_URL, RPC_URL.includes("127.0.0.1") ? 0 : 300);
  if ((await connection.getGenesisHash()) === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const cluster = RPC_URL.includes("devnet") ? "devnet" : "localnet";
  const deployKey = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));
  const timeLock = Number(arg("time-lock") ?? 5);
  const [memberB, memberC, admin, stranger] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  console.log(`program ${PROGRAM_ID.toBase58()}, deploy key ${deployKey.publicKey.toBase58()}`);
  console.log(`admin to be named: ${admin.publicKey.toBase58()} (on mainnet, the admin multisig)`);

  const before = await upgradeAuthority(connection, PROGRAM_ID);
  if (!before?.equals(deployKey.publicKey)) fail(`the upgrade authority is ${before?.toBase58()}, not the deploy key`);
  const programData = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], UPGRADEABLE_LOADER_ID)[0];

  // A reward mint for the config. `init_config` only records it; activation checks it (§3).
  const mint = await createMint(connection, deployKey, deployKey.publicKey, null, 0);
  const bins = new BinsClient(connection, Keypair.generate().publicKey, mint, deployment);
  if (await connection.getAccountInfo(bins.at.config)) fail("this deployment is already initialized: start a fresh validator");
  for (const key of [admin, stranger]) {
    record(`fund ${key === admin ? "the admin" : "a stranger"}`, await sendIxs(connection, [SystemProgram.transfer({ fromPubkey: deployKey.publicKey, toPubkey: key.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })], [deployKey]));
  }

  // 1. A 2-of-3 multisig with no config authority, as in D8; its vault takes the upgrade authority.
  const createKey = Keypair.generate();
  const [multisigPda] = squads.getMultisigPda({ createKey: createKey.publicKey });
  const [vault] = squads.getVaultPda({ multisigPda, index: 0 });
  const programConfig = await squads.accounts.ProgramConfig.fromAccountAddress(connection, squads.getProgramConfigPda({})[0]);
  const all = squads.types.Permissions.all();
  const create = squads.instructions.multisigCreateV2({
    treasury: programConfig.treasury,
    creator: deployKey.publicKey,
    multisigPda,
    configAuthority: null,
    threshold: 2,
    members: [deployKey.publicKey, memberB.publicKey, memberC.publicKey].map((key) => ({ key, permissions: all })),
    timeLock,
    createKey: createKey.publicKey,
    rentCollector: null,
  });
  // The vault pays for the config account in the transaction it executes.
  const fund = SystemProgram.transfer({ fromPubkey: deployKey.publicKey, toPubkey: vault, lamports: 0.01 * LAMPORTS_PER_SOL });
  record("create multisig and fund its vault", await sendIxs(connection, [create, fund], [deployKey, createKey]));
  // UpgradeableLoaderInstruction::SetAuthority (4), what `solana program set-upgrade-authority
  // --skip-new-upgrade-authority-signer-check` sends: the vault cannot sign outside Squads.
  const handOver = new TransactionInstruction({
    programId: UPGRADEABLE_LOADER_ID,
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: deployKey.publicKey, isSigner: true, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([4, 0, 0, 0]),
  });
  record("upgrade authority to the vault", await sendIxs(connection, [handOver], [deployKey]));
  const after = await upgradeAuthority(connection, PROGRAM_ID);
  check("the program's upgrade authority is the multisig's vault", !!after?.equals(vault), `${multisigPda.toBase58()} vault ${vault.toBase58()}`);

  // 2. Nobody outside the multisig can initialize.
  for (const [who, signer] of [["the deploy key", deployKey], ["a stranger", stranger]] as const) {
    const { err, logs } = await simulate(connection, await bins.initConfigIx(signer.publicKey, signer.publicKey), signer);
    check(`${who} cannot initialize`, !!err && logs.includes("NotUpgradeAuthority"), err ? "NotUpgradeAuthority" : "it succeeded");
  }

  // 3. init_config as a vault transaction: propose, approve twice, time lock, execute.
  const initIx = await bins.initConfigIx(vault, admin.publicKey);
  const transactionIndex = 1n;
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  record(
    "propose init_config for the vault",
    await sendIxs(
      connection,
      [
        squads.instructions.vaultTransactionCreate({
          multisigPda,
          transactionIndex,
          creator: deployKey.publicKey,
          vaultIndex: 0,
          ephemeralSigners: 0,
          transactionMessage: new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: [initIx] }),
          memo: "init_config",
        }),
        squads.instructions.proposalCreate({ multisigPda, creator: deployKey.publicKey, transactionIndex }),
      ],
      [deployKey],
    ),
  );
  const approve = (member: Keypair) =>
    sendIxs(connection, [squads.instructions.proposalApprove({ multisigPda, transactionIndex, member: member.publicKey })], [deployKey, member]);
  record("approved by the deploy key", await approve(deployKey));
  record("approved by member B", await approve(memberB));
  const execute = async () => {
    const { instruction } = await squads.instructions.vaultTransactionExecute({ connection, multisigPda, transactionIndex, member: deployKey.publicKey });
    return sendIxs(connection, [instruction], [deployKey]);
  };
  const early = await execute().then(
    (signature) => `executed: ${signature}`,
    (e: Error) => e.message + "\n" + ((e as { logs?: string[] }).logs ?? []).join("\n"),
  );
  check("execution waits for the time lock", /TimeLockNotReleased|0x1785/.test(early), "TimeLockNotReleased");
  check("nothing was initialized meanwhile", !(await connection.getAccountInfo(bins.at.config)));
  await sleep((timeLock + 2) * 1000);
  let signature: string | undefined;
  for (let attempt = 0; attempt < 10 && !signature; attempt++) {
    signature = await execute().catch(async (e: Error) => {
      if (!/TimeLockNotReleased|0x1785/.test(e.message + ((e as { logs?: string[] }).logs ?? []).join("\n"))) throw e;
      await sleep(2_000); // the validator's clock can trail wall time
      return undefined;
    });
  }
  record("execute init_config through the multisig", signature ?? fail("the time lock never released"));

  // 4. The config names the admin; the vault holds no admin power.
  const config = await (await bins.accounts()).config.fetch(bins.at.config, "confirmed");
  check("the config's admin is the key the multisig named", config.admin.equals(admin.publicKey), config.admin.toBase58());
  check("the config's reward mint", config.rewardMint.equals(mint));
  check("the vault is not the admin", !config.admin.equals(vault));
  const again = await simulate(connection, await bins.initConfigIx(deployKey.publicKey, deployKey.publicKey), deployKey);
  check("a second init_config is refused", !!again.err && /already in use|NotUpgradeAuthority/.test(again.logs));
  record("the named admin pauses intake", await bins.setPause(admin, true));
  check("intake is paused", (await (await bins.accounts()).config.fetch(bins.at.config, "confirmed")).intakePaused);
  record("the named admin resumes intake", await bins.setPause(admin, false));

  const runs = new URL("../../runs/", import.meta.url);
  mkdirSync(runs, { recursive: true });
  const file = new URL(`squads-init-${cluster}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, runs);
  writeFileSync(
    file,
    JSON.stringify(
      {
        cluster,
        program: PROGRAM_ID.toBase58(),
        squadsProgram: squads.PROGRAM_ID.toBase58(),
        multisig: multisigPda.toBase58(),
        vault: vault.toBase58(),
        threshold: 2,
        members: 3,
        timeLockSeconds: timeLock,
        admin: admin.publicKey.toBase58(),
        rewardMint: mint.toBase58(),
        signatures,
        results,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`\nPASS. Run record: ${file.pathname}`);
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
