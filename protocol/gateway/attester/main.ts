// The attester service's command line. From the repository root:
//   npm run attester -- keygen <key file>      a new key, owner-readable only; prints the public key, never the secret
//   npm run attester -- serve <config file>    runs the service (see attester.example.json)
import { loadConfig, startAttester, writeKeyFile } from "./service";

async function main(args: string[]) {
  const [command, path] = args;
  if (command === "keygen" && path) {
    const publicKey = writeKeyFile(path);
    console.log(`Wrote a new attester key to ${path} (mode 600).`);
    console.log(`Public key, for the Gateway's attester set: ${publicKey.toBase58()}`);
    return;
  }
  if (command === "serve" && path) {
    const config = loadConfig(path);
    const attester = await startAttester(config);
    console.log(JSON.stringify({ listening: attester.url, publicKey: attester.publicKey.toBase58(), chainId: config.ethereum.chainId.toString(), gateway: config.gateway.programId.toBase58() }));
    const stop = () => void attester.close().then(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }
  console.error("Usage: npm run attester -- keygen <key file> | serve <config file>");
  process.exitCode = 2;
}

main(process.argv.slice(2).filter((a) => a !== "--")).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
