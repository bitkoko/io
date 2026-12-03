// Closes the campaign of the deployment's Bin as the admin, who may do it at any time (spec §4.5):
// burns every reward token still in the reserve, ends intake for good and fixes the cost at the
// tokens holders hold. Shows the state before and after. Refuses mainnet.
//
//   BINS_KEYPAIR=<admin key> BINS_RPC_URL=https://api.devnet.solana.com npm run devnet-close

import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BinsClient, MAINNET_GENESIS_HASH, throttledConnection } from "../src/bins.js";
import { resolveDeployment } from "../src/node.js";

const RPC_URL = process.env.BINS_RPC_URL ?? "";
function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

async function main() {
  if (!RPC_URL) fail("Set BINS_RPC_URL (for example https://api.devnet.solana.com).");
  const keypairPath = process.env.BINS_KEYPAIR ?? fail("Set BINS_KEYPAIR to the admin key.");
  if (resolve(keypairPath) === resolve(homedir(), ".config/solana/id.json")) fail("Refusing ~/.config/solana/id.json.");
  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8"))));
  const connection = throttledConnection(RPC_URL, 300);
  if ((await connection.getGenesisHash()) === MAINNET_GENESIS_HASH) fail("Refusing to run on mainnet.");
  const deployment = await resolveDeployment(connection).catch((e: Error) => fail(e.message));
  const bins = (await BinsClient.open(connection, deployment)) ?? fail("This deployment has no Bin.");
  if (!(await bins.config()).admin.equals(admin.publicKey)) fail("BINS_KEYPAIR is not this deployment's admin.");

  const show = async (when: string) => {
    const [bin, campaign, quote] = await Promise.all([bins.bin(), bins.campaign(), bins.redemptionQuote()]);
    console.log(
      `${when}: bin ${Object.keys(bin.status)[0]}, campaign ${Object.keys(campaign.status)[0]}, cost ${bin.cost}, paid ${campaign.paid}, ` +
        `unallocated ${campaign.unallocated}, burned at close ${campaign.burnedAtClose}; ` +
        `${quote.open ? `redemption OPEN, tokens required now ${quote.tokensRequiredNow}` : `redemption not open (${quote.reason})`}`,
    );
    return { bin, campaign };
  };
  const before = await show("before");
  if (!("active" in before.campaign.status)) fail("The campaign is already closed.");
  const signature = await bins.close(admin, before.bin.recovery);
  console.log(`closed by the admin: ${signature}`);
  await show("after ");
}

main().catch((error) => {
  console.error(error);
  if (error?.logs) console.error(error.logs.join("\n"));
  process.exit(1);
});
