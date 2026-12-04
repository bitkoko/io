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

`keygen` prints only the public key. The admin adds that key to the Gateway with `set_attesters`. Copy
`attester.example.json` to `attester.local.json` (gitignored) and fill it in: the Gateway's program ID and the
cluster's genesis hash, two Ethereum providers on different hosts, and the reviewed contracts, each with the block
it was deployed in. **Both providers must keep logs back to that block:** every statement searches them. Some public
ones drop old logs or allow too few requests. The service makes that search at the start, and for its health check at most
every five minutes: it does not start if it fails, and the app offers no retirement while it fails. Relative paths are read from the config file's folder. The key file, `attester-data/` and
`*.local.json` are gitignored.

A statement can take half a minute when a provider asks for fewer requests, and the app waits 90 seconds for it. A proxy in
front of the service must wait as long.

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
- malformed requests;
- an incident that survives a restart;
- altered or conflicting answers;
- the command line.
