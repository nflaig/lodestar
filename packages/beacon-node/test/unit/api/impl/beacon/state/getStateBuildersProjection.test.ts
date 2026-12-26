import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ExecutionStatus} from "@lodestar/fork-choice";
import {SecretKey} from "@lodestar/native/blst";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, MAX_PENDING_DEPOSITS_PER_EPOCH, SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView, createCachedBeaconState, processSlots} from "@lodestar/state-transition";
import {generateBuilderPendingDeposits} from "@lodestar/state-transition/test-utils";
import {ssz} from "@lodestar/types";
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
  it("onboards two pending deposits in the actual Fulu to Gloas state transition", async () => {
    const {api, chain, config} = setup();
    const state = generateState({slot: forkSlot - 1}, config, true);
    if (!("pendingDeposits" in state) || !("eth1DepositIndex" in state)) throw Error("Fulu fixture required");
    // Fill each slot of the PTC sampler with active validators.
    const extra = state.validators.getReadonly(0).toValue();
    for (let i = state.validators.length; i < 2 * SLOTS_PER_EPOCH; i++) {
      const validator = ssz.phase0.Validator.toViewDU({
        ...extra,
        pubkey: SecretKey.fromBytes(Buffer.alloc(32, i + 1))
          .toPublicKey()
          .toBytes(),
      });
      state.validators.push(validator);
      state.balances.push(extra.effectiveBalance);
      state.previousEpochParticipation.push(0);
      state.currentEpochParticipation.push(0);
    }
    state.finalizedCheckpoint.epoch = 1;
    for (let i = 0; i < state.validators.length; i++) state.inactivityScores.push(0);
    const beaconConfig = createBeaconConfig(config, state.genesisValidatorsRoot);
    const deposits = generateBuilderPendingDeposits(beaconConfig, 2, 1000);
    // The Fulu epoch transition consumes the front of the queue before
    // Gloas can onboard builders. Use finalized validator top-ups ahead of them.
    const topUp = {...ssz.electra.PendingDeposit.defaultValue(), pubkey: extra.pubkey, amount: 1e9, slot: 1};
    for (let i = 0; i < MAX_PENDING_DEPOSITS_PER_EPOCH; i++)
      state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU(topUp));
    for (const deposit of deposits)
      state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU({...deposit, slot: 1}));
    state.commit();
    const fulu = createCachedBeaconState(state, {config: beaconConfig, pubkeyCache});
    chain.regen.getBlockSlotState.mockImplementationOnce(
      async (_head, slot) => new BeaconStateView(processSlots(fulu, slot))
    );
    const result = await api.getStateBuilders({stateId, builderIds: ["0", "1"]});
    if (!Array.isArray(result.data)) throw Error("builder rows required");
    expect(result.data).toHaveLength(2);
    for (const [i, row] of result.data.entries()) {
      expect(row.index).toBe(i);
      expect(row.status).toBe("active");
      expect(row.builder.balance).toBe(deposits[i].amount);
      expect(row.builder.pubkey).toEqual(deposits[i].pubkey);
    }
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
