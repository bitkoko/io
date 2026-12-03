// Regression probe for the step 5u review's client findings (docs/BINS-REVIEW-5U.md), fixed in step
// 5v. Run by scripts/localnet-review-probe.sh, which loads this checkout's program on a fresh local
// validator, runs `before`, upgrades the program with the same bytes and runs `same`, then upgrades
// it with a different build and runs `changed`:
//
//   npx tsx scripts/review-5u-probe.ts before|same|changed
//
// F4: the client builds and reads nothing for a deployment it was not given, and the check runs on
// every path a wallet uses (the `*Ix` builders), not only `send`. Unknown deployments fail closed;
// an upgrade to other bytes is refused, to the same bytes accepted.
// F3: lamports at a permit's address make no permit: `latestPermit` reports it absent.

import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { BinsClient, findDeployment, readProgramState, PROGRAM_ID, type Deployment } from "../src/bins.js";
import { localDeployment } from "../src/node.js";

const RPC_URL = "http://127.0.0.1:8899";
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures += 1;
}

/** The error message `promise` rejects with, or null if it resolves. */
async function refusal(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(
    () => null,
    (e: Error) => e.message,
  );
}

async function main() {
  const phase = process.argv[2];
  if (!["before", "same", "changed"].includes(phase)) throw new Error("phase: before, same or changed");
  const connection = new Connection(RPC_URL, "confirmed");
  const local = await localDeployment(connection);
  const state = await readProgramState(connection, PROGRAM_ID);
  console.log(`phase ${phase}: program data slot ${state.slot}, this checkout's build ${local.executableHash.slice(0, 16)}…`);
  const random = (): PublicKey => Keypair.generate().publicKey;
  const client = (deployment: Deployment) => new BinsClient(connection, random(), random(), deployment);
  // Builders a browser wallet would use, plus a read: each must refuse when the deployment is wrong.
  const paths = (bins: BinsClient) => [
    bins.redeemIx(random(), random(), 1n),
    bins.retireIx(random(), random(), random()),
    bins.closeIx(random(), random()),
    bins.setPauseIx(random(), true),
    bins.config(),
  ];

  if (phase === "before" || phase === "same") {
    const bins = client(local);
    const ix = await refusal(bins.redeemIx(random(), random(), 1n));
    check(`${phase}: the build this checkout made is accepted`, ix === null, ix ?? "");
  }
  if (phase === "changed") {
    const errors = await Promise.all(paths(client(local)).map(refusal));
    check(
      "changed: after an upgrade to other bytes, every builder and read refuses",
      errors.every((e) => e?.includes("is not the supported build")),
      errors[0] ?? "nothing refused",
    );
    return;
  }
  if (phase !== "before") return;

  const unknown = await refusal(findDeployment(connection));
  check("an unlisted deployment fails closed", unknown?.includes("is not a supported Bins deployment") ?? false, unknown ?? "accepted");
  const otherProgram = await refusal(client({ ...local, programId: random() }).redeemIx(random(), random(), 1n));
  check("a deployment for another program ID is refused", otherProgram?.includes("this client's IDL") ?? false, otherProgram ?? "accepted");
  const otherCluster = await refusal(client({ ...local, genesisHash: "11111111111111111111111111111111" }).config());
  check("a deployment on another cluster is refused", otherCluster?.includes("not on this cluster") ?? false, otherCluster ?? "accepted");
  const otherIdl = await refusal(client({ ...local, idlVersion: "0.2.0" }).setPauseIx(random(), true));
  check("a deployment speaking another IDL version is refused", otherIdl?.includes("speaks IDL") ?? false, otherIdl ?? "accepted");
  const authority = await refusal(client({ ...local, upgradeAuthority: random() }).closeIx(random(), random()));
  check("an unexpected upgrade authority is refused", authority?.includes("the upgrade authority is") ?? false, authority ?? "accepted");
  const otherBuild = await Promise.all(paths(client({ ...local, executableHash: "00".repeat(32) })).map(refusal));
  check(
    "another executable hash is refused on every builder and read",
    otherBuild.every((e) => e?.includes("is not the supported build")),
    otherBuild.map((e) => (e ? "refused" : "ACCEPTED")).join(", "),
  );

  // F3: fund revisions 0 and 1 of a permit that does not exist.
  const bins = client(local);
  const payer = Keypair.generate();
  await connection.confirmTransaction(await connection.requestAirdrop(payer.publicKey, LAMPORTS_PER_SOL), "confirmed");
  const source = random();
  const tx = new Transaction().add(
    ...[0, 1].map((revision) => SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: bins.at.permit(source, revision), lamports: 1_000_000 })),
  );
  await sendAndConfirmTransaction(connection, tx, [payer], { commitment: "confirmed" });
  const latest = await bins.latestPermit(source);
  const funded = await connection.getAccountInfo(bins.at.permit(source, 1));
  check(
    "lamports at two permit addresses make no permit",
    funded !== null && latest.status === "absent" && latest.revision === 0 && latest.permit === null,
    `status ${latest.status}, revision ${latest.revision}`,
  );
  const intake = await refusal(bins.retireIx(payer.publicKey, source));
  check("an intake on that source is refused before signing", intake?.includes("no permit for") ?? false, intake ?? "built");
}

main()
  .then(() => {
    if (failures > 0) {
      console.error(`${failures} check(s) failed`);
      process.exit(1);
    }
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
