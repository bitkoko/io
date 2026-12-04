import type { CollectionV1 } from "@metaplex-foundation/mpl-core";
import { publicKey } from "@metaplex-foundation/umi";
import { describe, expect, it } from "vitest";
import { routeCollectionPlugins, routeCollectionStatus, SEALED_AUTHORITY, successorPlugins } from "@/migration/route-collection";

const CREATOR = publicKey("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU");
const GATEWAY = publicKey("11111111111111111111111111111111");
const OTHER = publicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
const none = { type: "None" as const };

const collection = (overrides: Record<string, unknown> = {}) =>
  ({
    publicKey: OTHER,
    updateAuthority: GATEWAY,
    name: "Route",
    uri: "https://arweave.net/route",
    addBlocker: { authority: none, offset: 0n },
    royalties: { basisPoints: 500, creators: [{ address: CREATOR, percentage: 100 }], ruleSet: { type: "None" }, authority: none, offset: 0n },
    ...overrides,
  }) as unknown as CollectionV1;

const timing = (t: Partial<{ paused: boolean; closedAt: number; resumedAt: number; claimWindow: number; pending: number }> = {}) => ({ paused: false, closedAt: 0, resumedAt: 0, claimWindow: 604_800, ...t });

describe("route collection plugins", () => {
  it("lock royalties and the plugin list, with no delegate (the route is the update authority), AddBlocker last", () => {
    const plugins = routeCollectionPlugins({ royaltyBasisPoints: 500, royaltyWallet: CREATOR });
    expect(plugins.map((p) => p.type)).toEqual(["Royalties", "AddBlocker"]);
    expect(plugins[0]).toMatchObject({ authority: none, ruleSet: { type: "None" } });
    expect(routeCollectionPlugins().map((p) => p.type)).toEqual(["AddBlocker"]);
  });

  it("lock every successor plugin with authority None", () => {
    expect(successorPlugins([{ key: "bitkoko.spec", value: "gateway-v1" }]).every((p) => p.authority.type === "None")).toBe(true);
  });
});

describe("route collection status", () => {
  it("reads open, closing (with when it can be sealed) and sealed", () => {
    expect(routeCollectionStatus(collection(), GATEWAY, timing())).toEqual({ state: "open", paused: false, sealableAt: null, pending: 0, problems: [] });
    expect(routeCollectionStatus(collection(), GATEWAY, timing({ closedAt: 1_000, pending: 2 }))).toEqual({ state: "closing", paused: false, sealableAt: 605_800, pending: 2, problems: [] });
    // A resume after a pause restarts the claim window.
    expect(routeCollectionStatus(collection(), GATEWAY, timing({ closedAt: 1_000, resumedAt: 5_000 })).sealableAt).toBe(609_800);
    expect(routeCollectionStatus(collection({ updateAuthority: SEALED_AUTHORITY }), GATEWAY, timing({ closedAt: 1_000 }))).toEqual({ state: "sealed", paused: false, sealableAt: null, pending: 0, problems: [] });
  });

  it("flags a collection the route does not hold, a delegate, and a transfer veto", () => {
    expect(routeCollectionStatus(collection({ updateAuthority: CREATOR }), GATEWAY).problems).toEqual([
      "The collection's update authority is not this route: whoever holds it could stop the Gateway minting what was already retired.",
    ]);
    expect(routeCollectionStatus(collection({ updateDelegate: { additionalDelegates: [], authority: { type: "Address", address: OTHER } } }), GATEWAY).problems).toEqual([
      "The collection has an Update Delegate; a route collection has none, since a delegate could mint or change it.",
    ]);
    expect(routeCollectionStatus(collection({ oracles: [{}] }), GATEWAY).problems).toEqual(["An external plugin adapter is attached to the collection: it can reject transfers of every piece."]);
  });

  it("flags royalties that can still change, a missing lock, and plugins a route must not carry", () => {
    const royalties = { basisPoints: 500, creators: [], ruleSet: { __kind: "ProgramDenyList", fields: [[]] }, authority: { type: "UpdateAuthority" } };
    expect(routeCollectionStatus(collection({ royalties, addBlocker: undefined, permanentTransferDelegate: { authority: none } }), GATEWAY).problems).toEqual([
      "The collection has no AddBlocker locked with authority None.",
      "The collection's royalties can still be changed (their authority is not None).",
      "The collection's royalties carry a ProgramDenyList.",
      "The collection carries permanentTransferDelegate, which a route collection must not.",
    ]);
  });
});
