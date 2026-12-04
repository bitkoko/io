// The retirement router on the source chain (protocol/gateway/eth/contracts/BitkokoRetirementRouter.sol;
// GATEWAY-SPEC §3). The app retires a token by sending it to the router with `data = abi.encode(retirementAddress,
// deadline)`; the router forwards it in the same call, or reverts after the deadline so the token stays with its holder.
// A retirement signed while a route is open therefore cannot reach Ethereum after the deadline, which is kept shorter
// than the route's claim window: a "nothing arrived" statement after the window then settles a registered migration
// for good (Codex review of 1889b20, S1).
import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";

/**
 * keccak256 of the router's runtime code, as `forge build` makes it (solc 0.8.38, EVM cancun, optimizer off; pinned in
 * protocol/gateway/eth/foundry.toml). The app retires through a deployment's router only when its code is exactly this:
 * an address with other code, or none, could keep what it is sent. Checked against the build by the test bed.
 */
export const RETIREMENT_ROUTER_CODEHASH: Hex = "0xc4fc9a38b6b8840072069bbfecfd0d87eb600d979787cf35bbfeb502d54f51fc";

/** What the router is sent along with the token: where it goes, and until when (seconds since the epoch). */
export const routerData = (retirementAddress: Address, deadline: bigint): Hex =>
  encodeAbiParameters([{ type: "address" }, { type: "uint64" }], [retirementAddress, deadline]);

/** Whether `code` (what `eth_getCode` returns at the router's address) is the pinned router. */
export const isRetirementRouter = (code: Hex | undefined): boolean => !!code && code !== "0x" && keccak256(code) === RETIREMENT_ROUTER_CODEHASH;
