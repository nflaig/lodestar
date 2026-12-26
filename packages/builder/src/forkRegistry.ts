import {ApiClient, ApiError, routes} from "@lodestar/api";
import {PAYLOAD_BUILDER_VERSION} from "@lodestar/params";
import {TimeoutError, isFetchError, retry, toHex} from "@lodestar/utils";
import type {AssumedBuilderIdentity} from "./identity.js";

/** Startup balances come from the full upgrade on the trusted beacon node.
 * Confirm again on the exact proposal parent before passing any event to
 * the bidder. Never carry a vanished deposit or an optimistic top-up forward.
 */
export class ForkRegistry {
  private constructor(
    private readonly api: ApiClient,
    private readonly signal: AbortSignal,
    readonly identities: ReadonlyMap<string, AssumedBuilderIdentity>
  ) {}

  static async load(api: ApiClient, pubkeys: string[], indices: string, signal: AbortSignal): Promise<ForkRegistry> {
    const ids = indices.split(",");
    if (
      ids.length !== pubkeys.length ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !/^(0|[1-9][0-9]{0,14})$/.test(id))
    )
      throw Error("FORK_REGISTRY_INDICES");
    const expected = new Map(pubkeys.map((key, i) => [key, {index: Number(ids[i]), balanceGwei: 0}]));
    return retry(
      async () => {
        const head = await api.beacon.getBlockHeader({blockId: "head"}, {signal, timeoutMs: 2000});
        head.assertOk();
        const {root} = head.value();
        const confirmed = await new ForkRegistry(api, signal, expected).fetchProjection(toHex(root), 10_000);
        return new ForkRegistry(api, signal, confirmed);
      },
      {
        retries: 2,
        retryDelay: 100,
        signal,
        shouldRetry: (error) =>
          error instanceof ApiError
            ? /GLOAS_PROJECTION_(UNAVAILABLE|HEAD_CHANGED)/.test(error.message)
            : error instanceof TimeoutError || isFetchError(error),
      }
    );
  }

  async verify(root: string, isCurrent: () => boolean): Promise<Map<string, AssumedBuilderIdentity>> {
    return retry(() => this.fetchProjection(root, 2000), {
      retries: 1,
      retryDelay: 0,
      signal: this.signal,
      shouldRetry: (error) => isCurrent() && (error instanceof TimeoutError || isFetchError(error)),
    });
  }

  private async fetchProjection(root: string, timeoutMs: number): Promise<Map<string, AssumedBuilderIdentity>> {
    const response = await this.api.beacon.getStateBuilders(
      {
        stateId: "gloas-" + root,
        builderIds: Array.from(this.identities.keys()),
      },
      {signal: this.signal, timeoutMs}
    );
    response.assertOk();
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
