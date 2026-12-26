import {describe, expect, it} from "vitest";
import {ssz} from "@lodestar/types";
import {TimeoutError, toHex} from "@lodestar/utils";
import {ForkRegistry} from "../../src/forkRegistry.js";
import {getApiClientStub, mockApiErrorResponse, mockApiResponse} from "./utils/apiStub.js";
import {mockGetStateBuildersResponse} from "./utils/mocks.js";

describe("projected builder identities", () => {
  const signal = new AbortController().signal;
  const root = Buffer.alloc(32, 3);
  const pubkey = Buffer.alloc(48, 4);
  const key = toHex(pubkey);
  const row = mockGetStateBuildersResponse(5, {pubkey, balance: 40, status: "active"}).value()[0];
  const meta = {executionOptimistic: false, finalized: false};
  function setup() {
    const api = getApiClientStub();
    api.beacon.getBlockHeader.mockResolvedValue(
      mockApiResponse({data: {header: ssz.phase0.SignedBeaconBlockHeader.defaultValue(), root, canonical: true}, meta})
    );
    api.beacon.getStateBuilders.mockResolvedValue(mockApiResponse({data: [row], meta}));
    return api;
  }
  it("verifies the startup key and rechecks the proposal parent while keeping a conservative balance", async () => {
    const api = setup();
    const registry = await ForkRegistry.load(api, [key], "5", signal);
    expect(api.beacon.getStateBuilders).toHaveBeenLastCalledWith(
      {stateId: "gloas-" + toHex(root), builderIds: [key]},
      {signal, timeoutMs: 10_000}
    );
    expect(registry.identities.get(key)).toEqual({index: 5, balanceGwei: 40});
    api.beacon.getStateBuilders.mockResolvedValue(
      mockApiResponse({data: [{...row, builder: {...row.builder, balance: 60}}], meta})
    );
    const parent = toHex(Buffer.alloc(32, 7));
    await registry.verify(parent, () => true);
    expect(api.beacon.getStateBuilders).toHaveBeenLastCalledWith(
      {stateId: "gloas-" + parent, builderIds: [key]},
      {signal, timeoutMs: 2000}
    );
    expect(registry.identities.get(key)?.balanceGwei).toBe(40);
  });
  it("refreshes a displaced startup head and matches multiple signers in configured order", async () => {
    const api = setup();
    const stage = Buffer.alloc(48, 9);
    const stageRow = mockGetStateBuildersResponse(8, {pubkey: stage, balance: 35, status: "active"}).value()[0];
    const oldRoot = Buffer.alloc(32, 1);
    api.beacon.getBlockHeader.mockResolvedValueOnce(
      mockApiResponse({
        data: {header: ssz.phase0.SignedBeaconBlockHeader.defaultValue(), root: oldRoot, canonical: true},
        meta,
      })
    );
    api.beacon.getStateBuilders
      .mockResolvedValueOnce(await mockApiErrorResponse(409, {message: "GLOAS_PROJECTION_HEAD_CHANGED"}))
      .mockResolvedValue(mockApiResponse({data: [stageRow, row], meta}));
    const keys = [key, toHex(stage)];
    const registry = await ForkRegistry.load(api, keys, "5,8", signal);
    expect(api.beacon.getBlockHeader).toHaveBeenCalledTimes(2);
    expect(api.beacon.getStateBuilders.mock.calls.map(([args]) => args.stateId)).toEqual([
      "gloas-" + toHex(oldRoot),
      "gloas-" + toHex(root),
    ]);
    expect(registry.identities.get(key)?.index).toBe(5);
    expect(registry.identities.get(keys[1])?.index).toBe(8);
    await expect(ForkRegistry.load(api, keys, "8,5", signal)).rejects.toThrow("FORK_REGISTRY_MISMATCH");
    expect(api.beacon.getBlockHeader).toHaveBeenCalledTimes(3);
  });
  it("retries a transient error once on the same live proposal only", async () => {
    const api = setup();
    const registry = await ForkRegistry.load(api, [key], "5", signal);
    api.beacon.getStateBuilders.mockRejectedValueOnce(new TimeoutError());
    await registry.verify(toHex(root), () => true);
    expect(api.beacon.getStateBuilders).toHaveBeenCalledTimes(3);
    api.beacon.getStateBuilders.mockRejectedValueOnce(new TimeoutError());
    await expect(registry.verify(toHex(root), () => false)).rejects.toThrow(TimeoutError);
    expect(api.beacon.getStateBuilders).toHaveBeenCalledTimes(4);
  });
  it("refuses optimistic projections, lost or reduced deposits and index changes", async () => {
    const api = setup();
    const registry = await ForkRegistry.load(api, [key], "5", signal);
    for (const data of [
      [],
      [row, row],
      [{...row, index: 7}],
      [{...row, builder: {...row.builder, balance: 39}}],
      [{...row, builder: {...row.builder, pubkey: Buffer.alloc(48)}}],
    ]) {
      api.beacon.getStateBuilders.mockResolvedValue(mockApiResponse({data, meta}));
      await expect(registry.verify(toHex(root), () => true)).rejects.toThrow("FORK_REGISTRY_");
    }
    api.beacon.getStateBuilders.mockResolvedValue(mockGetStateBuildersResponse(5, {pubkey, balance: 40}));
    await expect(registry.verify(toHex(root), () => true)).rejects.toThrow("FORK_REGISTRY_UNVERIFIED");
    await expect(ForkRegistry.load(api, [key], "5,5", signal)).rejects.toThrow("FORK_REGISTRY_INDICES");
  });
});
