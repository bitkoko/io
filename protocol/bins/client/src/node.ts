// What the client needs from Node's file system: the deployment for a local validator, whose
// executable hash comes from this checkout's build. The scripts use it; a browser never loads it.

import { Connection } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { executableHash, findDeployment, isLocalEndpoint, localValidatorDeployment, type Deployment } from "./bins.js";

/** A local validator's deployment, built from `target/deploy/bitkoko_bins.so`. */
export async function localDeployment(
  connection: Connection,
  soPath: URL = new URL("../../target/deploy/bitkoko_bins.so", import.meta.url),
): Promise<Deployment> {
  return localValidatorDeployment(connection, await executableHash(readFileSync(soPath)));
}

/** `localDeployment` for a local endpoint, otherwise the supported deployment (`findDeployment`). */
export async function resolveDeployment(connection: Connection): Promise<Deployment> {
  return isLocalEndpoint(connection.rpcEndpoint) ? localDeployment(connection) : findDeployment(connection);
}
