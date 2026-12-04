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

`npm test`, from the repository root: what makes an attester sign nothing (its two providers disagreeing, a block not
final on both, a token moved out of a retirement address), the search through a contract's logs, the statement's
encoding against the specification's test values, and what a client refuses from an attester. `npm run typecheck`
checks the types.

End to end, a test bed runs three of these services between a local Ethereum and a local Solana chain, with one down,
one set up for another Gateway, and altered or conflicting answers. It shares code with the bitkoko.io app and is not
part of this repository.
