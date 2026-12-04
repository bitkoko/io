// The claim's limits: the instruction's own (protocol/gateway/program: MAX_NAME_LEN, MAX_URI_LEN, MAX_PROOF_LEN,
// MAX_CLAIM_METADATA_BYTES), counted the way the program counts them, a Rust String's length being its UTF-8 bytes and
// not its characters ("é" is two), and Solana's on one transaction. Approving, registering and retiring all check them,
// so metadata that fits here always fits a claim (Codex re-review R2; its review of 45daf32).
export const MAX_NAME_BYTES = 64;
export const MAX_URI_BYTES = 200;
export const MAX_PROOF_NODES = 24;
/** Name, URI and proof together: a one-copy claim must fit a transaction. */
export const MAX_CLAIM_METADATA_BYTES = 600;

/** Solana's limit on a transaction, signature included. */
const TRANSACTION_BYTES = 1232;
/** A one-copy claim as the Gate sends it (compute budget and signature included) without its name, URI and proof. */
const CLAIM_BYTES = 610;
/** What one more copy adds: its successor's address and an index to it. */
const BYTES_PER_COPY = 33;
/**
 * The most copies the app claims at once. Each runs six instructions, seven when someone sent SOL to its successor's
 * address first, and a transaction runs at most 64 in all: eight copies leave room for both that and a wallet's own.
 */
const MAX_COPIES_AT_ONCE = 8;

export const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** The longest proof in a metadata set of `pieces`. */
export const proofNodes = (pieces: number) => Math.ceil(Math.log2(Math.max(1, pieces)));

const metadataBytes = (name: string, uri: string, nodes: number) => utf8Bytes(name) + utf8Bytes(uri) + 32 * nodes;

/** Why a successor with this name, URI and proof could not be claimed; null when it fits. */
export function claimLimitProblem(name: string, uri: string, nodes = 0): string | null {
  if (!name) return "The name is empty.";
  if (!uri) return "The metadata URI is empty.";
  const nameBytes = utf8Bytes(name);
  if (nameBytes > MAX_NAME_BYTES) return `The name "${name}" is ${nameBytes} bytes in UTF-8; a claim takes at most ${MAX_NAME_BYTES}.`;
  const uriBytes = utf8Bytes(uri);
  if (uriBytes > MAX_URI_BYTES) return `The metadata URI is ${uriBytes} bytes in UTF-8; a claim takes at most ${MAX_URI_BYTES}.`;
  if (nodes > MAX_PROOF_NODES) return `The metadata proof has ${nodes} nodes; a claim takes at most ${MAX_PROOF_NODES}.`;
  const together = metadataBytes(name, uri, nodes);
  if (together > MAX_CLAIM_METADATA_BYTES) {
    return `The name, the metadata URI and the proof are ${together} bytes together; a claim takes at most ${MAX_CLAIM_METADATA_BYTES}. Use a shorter name or URI, or approve fewer pieces at once.`;
  }
  return null;
}

/** How many copies with this metadata one claim can mint. */
export function copiesPerClaim(name: string, uri: string, nodes: number): number {
  const room = TRANSACTION_BYTES - CLAIM_BYTES - metadataBytes(name, uri, nodes);
  return Math.max(1, Math.min(MAX_COPIES_AT_ONCE, 1 + Math.floor(room / BYTES_PER_COPY)));
}
