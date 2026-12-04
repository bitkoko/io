// The shape of a migrated collection on Solana (GATEWAY-SPEC §8), and how to read its state.
//
// The route itself (the Gateway's route PDA) holds the collection's update authority until the route is sealed, and
// the Gateway mints as it. Whoever holds that authority can remove any delegate or attach an Oracle that vetoes
// transfers, either of which would strand a holder who retired before the creator closed the route (Codex review
// G3), so nobody but the program holds it. The creator's Solana wallet signs the route and alone can close it; claims
// stay open for the deployment's claim window after that, and only then can anyone seal the route, which hands the
// collection to a key nobody can sign as. Everything that could change a piece after it is minted is locked with Core
// plugins whose authority is None. Proven in protocol/gateway/test-bed/route-collection.gateway.test.ts.
import { fetchCollection, mplCore, type CollectionV1 } from "@metaplex-foundation/mpl-core";
import { publicKey, type PublicKey } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { Connection, PublicKey as Web3Key } from "@solana/web3.js";
import { gatewayAddresses, gatewayProgram } from "./gateway-program";

/** GATEWAY-SPEC §8: sha256("bitkoko/sealed-authority/v1") read as a public key. Off the curve: nobody can sign as it. */
export const SEALED_AUTHORITY = publicKey("6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr");

const NONE = { type: "None" as const };

export interface RouteCollectionOptions {
  /** Basis points and the Solana wallet paid; fixed for good at creation. Omit both for no royalties. */
  royaltyBasisPoints?: number;
  royaltyWallet?: PublicKey;
}

/**
 * The collection's plugins at creation, in order (AddBlocker last, or it would block the ones after it). No Update
 * Delegate: the route is the update authority itself.
 */
export function routeCollectionPlugins({ royaltyBasisPoints, royaltyWallet }: RouteCollectionOptions = {}) {
  return [
    ...(royaltyWallet && royaltyBasisPoints
      ? [{ type: "Royalties" as const, basisPoints: royaltyBasisPoints, creators: [{ address: royaltyWallet, percentage: 100 }], ruleSet: { type: "None" as const }, authority: NONE }]
      : []),
    { type: "AddBlocker" as const, authority: NONE },
  ];
}

/** A successor's plugins at mint: provenance, name and URI, and the plugin list itself, each locked for good. */
export function successorPlugins(attributes: { key: string; value: string }[]) {
  return [
    { type: "Attributes" as const, attributeList: attributes, authority: NONE },
    { type: "ImmutableMetadata" as const, authority: NONE },
    { type: "AddBlocker" as const, authority: NONE },
  ];
}

export type RouteState =
  /** Retirements are offered and the Gateway mints. Pieces trade normally, but cannot go into a Bin yet. */
  | "open"
  /** The creator closed it: no new retirement is offered, but claims stay open until it can be sealed. */
  | "closing"
  /** Nobody can change it or add to it again. Its pieces can go into a Bin. */
  | "sealed";

/** The route account's timing (seconds since the epoch), and the deployment's claim window. */
export interface RouteTiming {
  paused: boolean;
  closedAt: number;
  resumedAt: number;
  claimWindow: number;
  /** Registered migrations not settled yet: the route cannot be sealed while any is. */
  pending?: number;
}

export interface RouteStatus {
  state: RouteState;
  paused: boolean;
  /** When a closing route's claim window ends (seconds since the epoch), if it is not paused before then; null otherwise. */
  sealableAt: number | null;
  /** Registered migrations not settled yet; it can be sealed only when this is 0 and the window has passed. */
  pending: number;
  problems: string[];
}

/** What state a route collection is in, and anything about it that breaks the rules of §8. */
export function routeCollectionStatus(collection: CollectionV1, route: PublicKey, timing?: RouteTiming): RouteStatus {
  const problems: string[] = [];
  const sealed = collection.updateAuthority === SEALED_AUTHORITY;
  if (!sealed && collection.updateAuthority !== route) {
    problems.push("The collection's update authority is not this route: whoever holds it could stop the Gateway minting what was already retired.");
  }
  if (collection.updateDelegate) problems.push("The collection has an Update Delegate; a route collection has none, since a delegate could mint or change it.");

  if ((collection.oracles?.length ?? 0) > 0 || (collection.lifecycleHooks?.length ?? 0) > 0 || (collection.linkedLifecycleHooks?.length ?? 0) > 0) {
    problems.push("An external plugin adapter is attached to the collection: it can reject transfers of every piece.");
  }
  if ((collection.appDatas?.length ?? 0) > 0 || (collection.linkedAppDatas?.length ?? 0) > 0 || (collection.dataSections?.length ?? 0) > 0) {
    problems.push("A data adapter is attached to the collection.");
  }
  if (!collection.addBlocker || collection.addBlocker.authority.type !== "None") problems.push("The collection has no AddBlocker locked with authority None.");
  const royalties = collection.royalties;
  if (royalties) {
    if (royalties.authority.type !== "None") problems.push("The collection's royalties can still be changed (their authority is not None).");
    const rule = "type" in royalties.ruleSet ? royalties.ruleSet.type : royalties.ruleSet.__kind;
    if (rule !== "None") problems.push(`The collection's royalties carry a ${rule}.`);
  }
  for (const key of ["permanentFreezeDelegate", "permanentTransferDelegate", "permanentBurnDelegate", "permanentFreezeExecute", "freezeExecute", "bubblegumV2", "groups"] as const) {
    if (collection[key]) problems.push(`The collection carries ${key}, which a route collection must not.`);
  }
  const closedAt = timing?.closedAt ?? 0;
  const state: RouteState = sealed ? "sealed" : closedAt > 0 ? "closing" : "open";
  const sealableAt = state === "closing" && timing ? Math.max(closedAt, timing.resumedAt) + timing.claimWindow : null;
  return { state, paused: timing?.paused ?? false, sealableAt, pending: timing?.pending ?? 0, problems };
}

/**
 * The route collection as the chain has it now, with the route account's timing; null where no collection is at that
 * address. Reads the route and the Gateway's config through the RPC as well as the collection.
 */
export async function readRouteCollection(rpcEndpoint: string, collection: string, route: string) {
  const umi = createUmi(rpcEndpoint, "confirmed").use(mplCore());
  const program = gatewayProgram(new Connection(rpcEndpoint, "confirmed"));
  const [account, routeAccount, config] = await Promise.all([
    fetchCollection(umi, publicKey(collection)).catch(() => null),
    program.account.route.fetchNullable(new Web3Key(route)),
    program.account.config.fetchNullable(gatewayAddresses(program.programId).config),
  ]);
  if (!account) return null;
  const timing: RouteTiming | undefined =
    routeAccount && config
      ? {
          paused: routeAccount.paused,
          closedAt: routeAccount.closedAt.toNumber(),
          resumedAt: routeAccount.resumedAt.toNumber(),
          claimWindow: config.claimWindow.toNumber(),
          pending: routeAccount.pending.toNumber(),
        }
      : undefined;
  return { collection: account, ...routeCollectionStatus(account, publicKey(route), timing) };
}
