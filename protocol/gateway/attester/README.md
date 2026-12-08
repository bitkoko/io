# Bitkoko Gateway — attester service

One attester's HTTP service ([GATEWAY-SPEC](../../../docs/GATEWAY-SPEC.md) §4 and §13). It reads Ethereum under every
rule of §4 (`src/migration/attester.ts`), signs balance statements with its own ed25519 key, and keeps a log of what
it signed and of every incident. The app collects a threshold of signatures with `collectStatement`
(`src/migration/attester-api.ts`), then records them with `record_statement` and claims.

Local chains and the Sepolia to devnet test deployment only so far.

## Run

From the repository root:

```bash
npm run attester -- keygen protocol/gateway/attester/attester-key.json
```

```bash
npm run attester -- serve protocol/gateway/attester/attester.local.json
```

`keygen` prints only the public key. The admin proposes that key with `propose_attesters`; it counts once
the claim window has passed and anyone has sent `apply_attesters` (§9). Only a new Gateway's first attesters need no wait. Copy
`attester.example.json` to `attester.local.json` (gitignored) and fill it in: the Gateway's program ID and the
cluster's genesis hash, two Ethereum providers, and the reviewed contracts, each with its `fromBlock`. **The two providers must be
two companies' that do not share an upstream.** The service does not start with two URLs of one, however written, and looks their
names up: a name that leads to this machine (`localtest.me`, say) is this machine, and so is every address on its network
interfaces, its LAN and public ones too. One node on this machine is allowed for the local chain, 31337, only. It looks again every
few minutes and stops signing if a name has come to lead here, and each connection must end on this machine exactly when its
provider did at the start. A node on this machine reached through address translation (a cloud's public address, a container's
own) is not seen as this machine: do not pair it with the same node's other address. **`fromBlock` is the
block that created that contract, exactly, or 0** (the Shared Storefront's is 11374506): what left a retirement address before it
is not seen (§4, step 6). The service asks both providers for the contract's code at the block before it and at it, and does not
start unless it was not there and then was, so both must keep old state (0 needs no check). **Both providers must keep logs back to that block:** every statement searches them. Some public
ones drop old logs or allow too few requests. The service makes that search at the start, and for its health check at most
every five minutes: it does not start if it fails, and the app offers no retirement while it fails. Relative paths are read from the config file's folder. The key file, `attester-data/` and
`*.local.json` are gitignored.

A statement can take half a minute when a provider asks for fewer requests, and the app waits 90 seconds for it. A proxy in
front of the service must wait as long.

**On the public internet** put a proxy in front that ends TLS and limits how many requests one address may make. Anyone may ask for
a statement, each one costs searches by both providers, and the service handles `maxInFlight` at once (16) and answers 503 to
the rest. By itself it answers malformed requests, gives a client 10 seconds to send one, and counts only requests that have arrived.

## API

| | |
|---|---|
| `GET /v1/health` | its public key, the Gateway and chain it serves, its finalized block, its reviewed contracts, and the number of incidents. Answers 503 when a provider cannot make the log search a statement needs |
| `POST /v1/statements` | `{purpose: "migrate", target: <route>, recipient, chainId, contract, tokenId, block?}`. Answers 200 with the signed statement, 422 `{refused, incident?}`, or 400 for a malformed request |
| `GET /v1/incidents` | every incident it recorded |

## Tests

`npm run test:gateway` runs `protocol/gateway/test-bed/attester-service.gateway.test.ts`. It starts three of these
services and migrates a token through them. It also covers:
- an attester down;
- strangers and attesters set up for another Gateway;
- malformed requests (and `src/test/attester-service.test.ts`: request targets that are no address, requests never finished);
- an incident that survives a restart;
- altered or conflicting answers;
- the command line.
