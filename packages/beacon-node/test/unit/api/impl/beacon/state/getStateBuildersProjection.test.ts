import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ExecutionStatus} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView, createCachedBeaconState} from "@lodestar/state-transition";
import {getBeaconStateApi} from "../../../../../../src/api/impl/beacon/state/index.js";
import {getApiTestModules} from "../../../../../utils/api.js";
import {generateState} from "../../../../../utils/state.js";
import {generateProtoBlock} from "../../../../../utils/typeGenerator.js";

describe("Gloas registry projection", () => {
  const forkSlot = 3 * SLOTS_PER_EPOCH;
  const blockRoot = "0x" + "33".repeat(32);
  const stateId = "gloas-" + blockRoot;
  function setup() {
    const config = getConfig(ForkName.gloas, 3);
    const modules = getApiTestModules({config});
    const {chain, forkChoice} = modules;
    const head = generateProtoBlock({slot: forkSlot - 1, blockRoot, executionStatus: ExecutionStatus.Valid});
    forkChoice.getHead.mockReturnValue(head);
    Object.defineProperty(chain.clock, "currentSlot", {value: head.slot, configurable: true});
    Object.assign(chain.opts, {emitPayloadAttributes: true});
    const state = generateState({slot: forkSlot}, config, true);
    const view = new BeaconStateView(
      createCachedBeaconState(state, {config: createBeaconConfig(config, state.genesisValidatorsRoot), pubkeyCache})
    );
    chain.regen.getBlockSlotState.mockResolvedValue(view);
    return {api: getBeaconStateApi(modules), config, head, chain, forkChoice};
  }
  it("refuses distant, stale, post-fork and unscheduled projections", async () => {
    const {api, chain, forkChoice, head, config} = setup();
    for (const [slot, now] of [
      [forkSlot - SLOTS_PER_EPOCH - 1, forkSlot - SLOTS_PER_EPOCH - 1],
      [forkSlot - 4, forkSlot - 1],
      [forkSlot, forkSlot],
    ]) {
      Object.defineProperty(chain.clock, "currentSlot", {value: now, configurable: true});
      forkChoice.getHead.mockReturnValueOnce({...head, slot});
      await expect(api.getStateBuilders({stateId})).rejects.toThrow("GLOAS_PROJECTION_UNAVAILABLE");
    }
    Object.assign(config, {GLOAS_FORK_EPOCH: Infinity});
    await expect(api.getStateBuilders({stateId})).rejects.toThrow("GLOAS_PROJECTION_UNAVAILABLE");
    expect(chain.regen.getBlockSlotState).not.toHaveBeenCalled();
  });
  it("reads a projected upgrade only for the current verified parent", async () => {
    const {api, chain, head} = setup();
    const result = await api.getStateBuilders({stateId});
    expect(result.meta).toMatchObject({executionOptimistic: false, finalized: false});
    expect(chain.regen.getBlockSlotState).toHaveBeenCalledWith(
      head,
      forkSlot,
      {dontTransferCache: true},
      expect.anything()
    );
  });
  it("rejects stale, disabled and optimistic projections and a head change during regen", async () => {
    const {api, chain, head, forkChoice} = setup();
    await expect(api.getStateBuilders({stateId: stateId + "0"})).rejects.toThrow("GLOAS_PROJECTION_UNAVAILABLE");
    Object.assign(chain.opts, {emitPayloadAttributes: false});
    await expect(api.getStateBuilders({stateId})).rejects.toThrow("GLOAS_PROJECTION_UNAVAILABLE");
    Object.assign(chain.opts, {emitPayloadAttributes: true});
    forkChoice.getHead.mockReturnValueOnce(
      generateProtoBlock({slot: head.slot, blockRoot, executionStatus: ExecutionStatus.Syncing})
    );
    await expect(api.getStateBuilders({stateId})).rejects.toThrow("GLOAS_PROJECTION_UNAVAILABLE");
    expect(chain.regen.getBlockSlotState).not.toHaveBeenCalled();
    forkChoice.getHead.mockReturnValueOnce(head).mockReturnValueOnce({...head, blockRoot: "0x00"});
    await expect(api.getStateBuilders({stateId})).rejects.toThrow("GLOAS_PROJECTION_HEAD_CHANGED");
  });
});
