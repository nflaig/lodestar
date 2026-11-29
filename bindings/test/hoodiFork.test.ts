import {createBeaconConfig} from "@lodestar/config";
import {networksChainConfig} from "@lodestar/config/networks";
import {BUILDER_WITHDRAWAL_PREFIX, DOMAIN_DEPOSIT, SLOTS_PER_EPOCH} from "@lodestar/params";
import {type electra, ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import {createBeaconStateView} from "../../packages/state-transition/src/stateView/stateViewFactory.js";
import {SecretKey} from "../src/blst.js";
import bindings from "../src/index.js";
import {pubkeyCache} from "../src/pubkeys.js";
import {createStfState} from "./stfFixture.js";

describe("Hoodi first Gloas state", () => {
  it("onboards five queued builder identities with identical native and TypeScript state roots", () => {
    const config = networksChainConfig.hoodi;
    const forkSlot = config.GLOAS_FORK_EPOCH * SLOTS_PER_EPOCH;
    expect(forkSlot).toBe(4595712);
    const value = createStfState();
    value.slot = forkSlot - 1;
    value.genesisTime = 1742213400;
    value.genesisValidatorsRoot = Buffer.from(
      "212f13fc4df078b6cb7db228f1c8307566dcecf900867401a92023d7ba99cb5f",
      "hex"
    );
    value.fork = {
      currentVersion: config.FULU_FORK_VERSION,
      epoch: config.FULU_FORK_EPOCH,
      previousVersion: config.ELECTRA_FORK_VERSION,
    };
    for (let index = value.validators.length; index < 64; index++) {
      const seed = new Uint8Array(32);
      seed[0] = index + 1;
      value.validators.push({...value.validators[0], pubkey: SecretKey.fromKeygen(seed).toPublicKey().toBytes()});
      value.balances.push(32_000_000_000);
      value.previousEpochParticipation.push(0);
      value.currentEpochParticipation.push(0);
      value.inactivityScores.push(0);
    }
    const forkRoot = ssz.phase0.ForkData.hashTreeRoot({
      currentVersion: config.GENESIS_FORK_VERSION,
      genesisValidatorsRoot: new Uint8Array(32),
    });
    const domain = new Uint8Array(32);
    domain.set(DOMAIN_DEPOSIT);
    domain.set(forkRoot.subarray(0, 28), 4);
    const deposits: electra.PendingDeposit[] = Array.from({length: 5}, (_, index) => {
      const seed = new Uint8Array(32);
      seed[0] = index + 100;
      const secret = SecretKey.fromKeygen(seed);
      const deposit = ssz.electra.PendingDeposit.defaultValue();
      deposit.pubkey = secret.toPublicKey().toBytes();
      deposit.withdrawalCredentials[0] = BUILDER_WITHDRAWAL_PREFIX;
      deposit.amount = 10_000_000_000;
      deposit.slot = forkSlot - 1;
      deposit.signature = secret
        .sign(
          ssz.phase0.SigningData.hashTreeRoot({
            domain,
            objectRoot: ssz.phase0.DepositMessage.hashTreeRoot(deposit),
          })
        )
        .toBytes();
      return deposit;
    });
    value.pendingDeposits = deposits;
    pubkeyCache.ensureCapacity(value.validators.length);
    const bytes = ssz.fulu.BeaconState.serialize(value);
    const nativeConfig = new bindings.BeaconConfig(config, value.genesisValidatorsRoot);
    const native = bindings.BeaconStateView.createFromBytes(bytes, nativeConfig);
    const ts = createBeaconStateView({
      config: createBeaconConfig(config, value.genesisValidatorsRoot),
      nativeStateTransition: false,
      stateBytes: bytes,
    });
    const views: {release(): void}[] = [native, ts];
    try {
      expect(native.hashTreeRoot()).toEqual(ts.hashTreeRoot());
      const nativePost = native.processSlots(forkSlot, {dontTransferCache: true});
      views.push(nativePost);
      const tsPost = ts.processSlots(forkSlot, {dontTransferCache: true});
      views.push(tsPost);
      expect(nativePost.forkName).toBe("gloas");
      expect(tsPost.forkName).toBe("gloas");
      const result = ssz.gloas.BeaconState.deserialize(nativePost.serialize());
      expect(result.executionPayloadAvailability.get(forkSlot % result.executionPayloadAvailability.bitLen)).toBe(
        false
      );
      expect(result.builders.map((builder) => builder.pubkey)).toEqual(deposits.map((deposit) => deposit.pubkey));
      expect(result.builders.map((builder) => builder.balance)).toEqual(Array(5).fill(10_000_000_000));
      expect(result.pendingDeposits).toHaveLength(0);
      expect(nativePost.hashTreeRoot()).toEqual(tsPost.hashTreeRoot());
    } finally {
      for (const view of views.reverse()) view.release();
    }
  });
});
