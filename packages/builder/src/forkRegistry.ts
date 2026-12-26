import {ApiClient, routes} from "@lodestar/api";
import {PAYLOAD_BUILDER_VERSION} from "@lodestar/params";
import {toHex} from "@lodestar/utils";
import type {AssumedBuilderIdentity} from "./identity.js";

/** Startup balances come from the full upgrade on the trusted beacon node.
 * Confirm again on the exact proposal parent before passing any event to
 * the bidder. Never carry a vanished deposit or an optimistic top-up forward.
 */
export class ForkRegistry {
  private constructor(
    private readonly api: ApiClient,
    readonly identities: ReadonlyMap<string, AssumedBuilderIdentity>
  ) {}

  static async load(api: ApiClient, pubkeys: string[], indices: string): Promise<ForkRegistry> {
    const ids = indices.split(",");
    if (
      ids.length !== pubkeys.length ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !/^(0|[1-9][0-9]{0,14})$/.test(id))
    )
      throw Error("FORK_REGISTRY_INDICES");
    const {root} = (await api.beacon.getBlockHeader({blockId: "head"})).value();
    const expected = new Map(pubkeys.map((key, i) => [key, {index: Number(ids[i]), balanceGwei: 0}]));
    const confirmed = await new ForkRegistry(api, expected).verify(toHex(root));
    return new ForkRegistry(api, confirmed);
  }

  async verify(root: string): Promise<Map<string, AssumedBuilderIdentity>> {
    const response = await this.api.beacon.getStateBuilders({
      stateId: "gloas-" + root,
      builderIds: Array.from(this.identities.keys()),
    });
    if (response.meta().executionOptimistic !== false || response.meta().finalized !== false) {
      throw Error("FORK_REGISTRY_UNVERIFIED");
    }
    return validateProjection(this.identities, response.value());
  }
}

export function validateProjection(
  expected: ReadonlyMap<string, AssumedBuilderIdentity>,
  rows: routes.beacon.BuilderResponse[]
): Map<string, AssumedBuilderIdentity> {
  const result = new Map<string, AssumedBuilderIdentity>();
  for (const {builder, status, index} of rows) {
    const key = toHex(builder.pubkey);
    const id = expected.get(key);
    if (
      !id ||
      id.index !== index ||
      status !== "active" ||
      builder.version !== PAYLOAD_BUILDER_VERSION ||
      !Number.isSafeInteger(builder.balance) ||
      builder.balance <= 0 ||
      builder.balance < id.balanceGwei ||
      result.has(key)
    ) {
      throw Error("FORK_REGISTRY_MISMATCH");
    }
    result.set(key, {index, balanceGwei: builder.balance});
  }
  if (result.size !== expected.size) throw Error("FORK_REGISTRY_INCOMPLETE");
  return result;
}
