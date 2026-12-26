import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {BUILDER_INDEX_SELF_BUILD, ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {ErrorAborted, defer, toHex, toRootHex} from "@lodestar/utils";
import {Builder, BuilderModules} from "../../src/builder.js";
import {ForkRegistry} from "../../src/forkRegistry.js";
import {AsyncCommitmentJournal} from "../../src/services/asyncCommitmentJournal.js";
import {BlockObserver, ObservedBlock} from "../../src/services/blockObserver.js";
import {BuilderSigner} from "../../src/services/builderSigner.js";
import {BuilderSigningGuard} from "../../src/services/builderSigningGuard.js";
import {BuilderStatusTracker} from "../../src/services/builderStatusTracker.js";
import {GossipStage} from "../../src/services/gossipStages.js";
import {HeadTracker} from "../../src/services/headTracker.js";
import {PayloadStore} from "../../src/services/payloadStore.js";
import {ProposerPreferencesRecovery} from "../../src/services/proposerPreferencesRecovery.js";
import {ProposerPreferencesTracker} from "../../src/services/proposerPreferencesTracker.js";
import {getApiClientStub, mockApiResponse} from "./utils/apiStub.js";
import {biddingOptions, createBiddingModules, getPayloadSourceStub} from "./utils/bidding.js";
import {ClockMock} from "./utils/clock.js";
import {getMockedLogger} from "./utils/logger.js";
import {mockGetStateBuildersResponse, mockPendingPayments} from "./utils/mocks.js";
import {mockBuiltPayload} from "./utils/payload.js";

const {EventType} = routes.events;
const topics = [EventType.headV2, EventType.block, EventType.proposerPreferences, EventType.payloadAttributes];

describe("Builder", () => {
  let api: ReturnType<typeof getApiClientStub>;
  let logger: ReturnType<typeof getMockedLogger>;
  let controller: AbortController;
  let clock: ClockMock;
  let modules: BuilderModules;

  beforeEach(() => {
    const config = getConfig(ForkName.gloas);
    logger = getMockedLogger();
    api = getApiClientStub();
    api.events.eventstream.mockResolvedValue(mockApiResponse({data: undefined, meta: undefined}));
    controller = new AbortController();
    clock = new ClockMock();
    const secretKey = SecretKey.fromBytes(Buffer.alloc(32, 1));
    const keypair = {secretKey, publicKey: secretKey.toPublicKey()};
    const builderSigner = new BuilderSigner(createBeaconConfig(config, Buffer.alloc(32)), keypair);
    const proposerPreferencesTracker = new ProposerPreferencesTracker();
    const headTracker = new HeadTracker();
    const payloadStore = new PayloadStore();
    const payloadSource = getPayloadSourceStub();
    modules = {
      opts: {
        logger,
        config,
        keypair,
        abortController: controller,
        api,
        executionFeeRecipient: Buffer.alloc(20),
        metrics: null,
        payloadSource,
        bidding: biddingOptions,
        reveal: {},
      },
      builderSigner,
      builderStatusTracker: new BuilderStatusTracker(api, logger, 1, null),
      blockObserver: new BlockObserver(config, logger, api),
      proposerPreferencesTracker,
      proposerPreferencesRecovery: new ProposerPreferencesRecovery(
        {config, logger, tracker: proposerPreferencesTracker, metrics: null, signal: controller.signal},
        {
          primary: {id: "primary", api},
          additional: [],
          genesisValidatorsRoot: toRootHex(Buffer.alloc(32)),
          genesisTime: 0,
          timeoutMs: 1000,
        }
      ),
      clock,
      index: 1,
      payloadStore,
      builderApi: null,
      ...createBiddingModules({
        api,
        config,
        logger,
        clock,
        builderSigner,
        proposerPreferencesTracker,
        headTracker,
        payloadStore,
        payloadSource,
        signal: controller.signal,
      }),
    };
  });

  it.each([false, true])(
    "routes interleaved primary and alternate contexts through one standard handler (enabled=%s)",
    async (alternateBranches) => {
      modules.opts.bidding = {...modules.opts.bidding, alternateBranches};
      const alternate = vi.spyOn(modules.bidder, "onAlternatePayloadAttributes").mockImplementation(() => {});
      const attributes = vi.spyOn(modules.bidder, "onPayloadAttributes").mockResolvedValue();
      const builder = new Builder(modules);
      const subscription = api.events.eventstream.mock.calls[0][0];
      expect(subscription.topics).toEqual(topics);
      const primaryEvent = {version: ForkName.gloas, data: ssz.gloas.SSEPayloadAttributes.defaultValue()};
      const message: routes.events.AlternatePayloadAttributesEvent = {
        ...primaryEvent,
        version: ForkName.gloas,
        context: {role: "alternate", dependentRoot: Buffer.alloc(32), builders: []},
      };
      for (let i = 0; i < 3; i++) {
        subscription.onEvent({type: EventType.payloadAttributes, message: primaryEvent});
        subscription.onEvent({type: EventType.payloadAttributes, message});
      }
      expect(attributes.mock.calls.map(([event]) => event)).toEqual([
        primaryEvent,
        message,
        primaryEvent,
        message,
        primaryEvent,
        message,
      ]);
      expect(alternate).not.toHaveBeenCalled();
      await builder.close();
    }
  );

  afterEach(() => {
    controller.abort();
    vi.restoreAllMocks();
  });

  it.each([2, 3])("routes all identity lifecycle work when builder %s is selected", async (selectedBuilder) => {
    const secretKey = SecretKey.fromBytes(Buffer.alloc(32, 2));
    const extra = createBiddingModules({
      api,
      config: modules.opts.config,
      logger,
      clock,
      builderSigner: new BuilderSigner(createBeaconConfig(modules.opts.config, Buffer.alloc(32)), {
        secretKey,
        publicKey: secretKey.toPublicKey(),
      }),
      proposerPreferencesTracker: modules.proposerPreferencesTracker,
      payloadStore: modules.payloadStore,
      payloadSource: modules.opts.payloadSource,
      signal: controller.signal,
      index: 2,
    });
    if (selectedBuilder !== 2) {
      extra.ledger.recordRevision({
        slot: 0,
        parentBlockHash: toRootHex(Buffer.alloc(32)),
        parentBlockRoot: toRootHex(Buffer.alloc(32)),
        blockHash: toRootHex(Buffer.alloc(32, 1)),
        valueGwei: 1,
        signedBidRoot: toRootHex(Buffer.alloc(32, 2)),
      });
    }
    const status = new BuilderStatusTracker(api, logger, 2, null);
    const stage: GossipStage = {
      deadlineBps: 9750,
      builderIndex: 2,
      ledger: extra.ledger,
      bidStore: extra.bidStore,
      bidPublisher: extra.bidPublisher,
      getBuilderStatus: () => status.getStatus(),
    };
    const journal = Object.create(AsyncCommitmentJournal.prototype) as AsyncCommitmentJournal;
    const prune = vi.spyOn(journal, "prune").mockResolvedValue();
    const close = vi.spyOn(journal, "close").mockResolvedValue();
    const snapshot = {slot: 31, state: toRootHex(Buffer.alloc(32)), pending: new Map<number, number>()};
    vi.spyOn(modules.builderStatusTracker, "fetchPaymentSnapshot").mockResolvedValue(snapshot);
    const poll = vi.spyOn(status, "poll").mockResolvedValueOnce(false).mockResolvedValue(true);
    vi.spyOn(modules.builderStatusTracker, "poll").mockResolvedValue(true);
    const primarySettle = vi.spyOn(modules.ledger, "settlePaymentsBefore");
    const secondarySettle = vi.spyOn(stage.ledger, "settlePaymentsBefore");
    modules.gossipIdentities = [{stage, builderStatusTracker: status, revealer: extra.revealer, journal}];
    const primaryReveal = vi.spyOn(modules.revealer, "onBlock").mockRejectedValue(Error("failed primary"));
    const extraReveal = vi.spyOn(extra.revealer, "onBlock").mockResolvedValue();
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    api.beacon.getBlockV2.mockResolvedValue(
      mockApiResponse({data: block, meta: {version: ForkName.gloas, executionOptimistic: false, finalized: false}})
    );
    const builder = new Builder(modules);
    api.events.eventstream.mock.calls[0][0].onEvent({
      type: EventType.block,
      message: {
        slot: 0,
        block: toRootHex(Buffer.alloc(32, 8)),
        builderIndex: selectedBuilder,
        executionOptimistic: false,
      },
    });
    await vi.waitFor(() => expect(extraReveal).toHaveBeenCalledOnce());
    expect(primaryReveal).toHaveBeenCalledOnce();
    await clock.tickSlotFns(1, controller.signal);
    expect(prune).toHaveBeenCalledWith(1);
    await vi.waitFor(() => expect(primarySettle).toHaveBeenCalledWith(29));
    expect(poll).toHaveBeenCalledWith(0, snapshot);
    expect(secondarySettle).not.toHaveBeenCalled();
    await clock.tickSlotFns(2, controller.signal);
    await vi.waitFor(() => expect(secondarySettle).toHaveBeenCalledWith(29));
    await clock.tickEpochFns(1, controller.signal);
    expect(poll).toHaveBeenCalledWith(1, snapshot);
    await builder.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects additional identities without durable storage before opening network connections", async () => {
    const secretKey = SecretKey.fromBytes(Buffer.alloc(32, 2));
    await expect(
      Builder.init({
        ...modules.opts,
        gossipIdentities: [{keypair: {secretKey, publicKey: secretKey.toPublicKey()}, deadlineBps: 9750}],
      })
    ).rejects.toThrow("GOSSIP_STAGES_REQUIRE_COMMITMENT_DIRECTORY");
    expect(api.events.eventstream).not.toHaveBeenCalled();
  });

  it("starts all five assumed identities before Gloas and verifies every staged pubkey after the fork", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "builder-fork-identities-"));
    const keypairs = [
      modules.opts.keypair,
      ...[2, 3, 4, 5].map((byte) => {
        const secretKey = SecretKey.fromBytes(Buffer.alloc(32, byte));
        return {secretKey, publicKey: secretKey.toPublicKey()};
      }),
    ];
    const trackers: BuilderStatusTracker[] = [];
    const poll = BuilderStatusTracker.prototype.poll;
    const getStatus = BuilderStatusTracker.prototype.getStatus;
    const scheduledPoll = vi.spyOn(BuilderStatusTracker.prototype, "getStatus").mockImplementation(function (
      this: BuilderStatusTracker
    ) {
      if (!trackers.includes(this)) trackers.push(this);
      return getStatus.call(this);
    });
    vi.spyOn(AsyncCommitmentJournal, "start").mockImplementation(async () => {
      const journal = Object.create(AsyncCommitmentJournal.prototype) as AsyncCommitmentJournal;
      vi.spyOn(journal, "prune").mockResolvedValue();
      vi.spyOn(journal, "close").mockResolvedValue();
      return journal;
    });
    api.beacon.getGenesis.mockResolvedValue(
      mockApiResponse({
        data: {...ssz.phase0.Genesis.defaultValue(), genesisTime: Math.floor(Date.now() / 1000)},
      })
    );
    Object.assign(api, {config: {getSpec: vi.fn().mockResolvedValue(mockApiResponse({data: {}, meta: undefined}))}});
    api.node.getSyncingStatus.mockResolvedValue(
      mockApiResponse({
        data: {headSlot: 0, syncDistance: 0, isSyncing: false, isOptimistic: false, elOffline: false},
      })
    );
    let builder: Builder | undefined;
    try {
      builder = await Builder.init({
        ...modules.opts,
        config: getConfig(ForkName.gloas, 1),
        commitmentDir: directory,
        assumedIdentity: {index: 0, balanceGwei: 10_000_000_000},
        payloadSource: {...modules.opts.payloadSource, supportsUpdates: true},
        bidding: {...biddingOptions, updateIntervalMs: 25},
        gossipIdentities: keypairs.slice(1).map((keypair, i) => ({
          keypair,
          deadlineBps: [9750, 9930, 10000, 10200][i],
          assumedIdentity: {index: i + 1, balanceGwei: 10_000_000_000},
        })),
      });
      expect(api.beacon.getStateBuilders).not.toHaveBeenCalled();
      expect(trackers).toHaveLength(5);
      for (let i = 1; i < 5; i++) {
        expect(logger.info).toHaveBeenCalledWith(
          "Initialized staged gossip identity",
          expect.objectContaining({builderIndex: i})
        );
      }
      scheduledPoll.mockRestore();
      api.beacon.getStateBuilders.mockImplementation(async ({builderIds}) => {
        const index = keypairs.findIndex((keypair) => toHex(keypair.publicKey.toBytes()) === builderIds?.[0]);
        expect(index).toBeGreaterThanOrEqual(0);
        return mockApiResponse({
          data: [
            {
              index: index === 2 ? 9 : index,
              status: "active",
              builder: {
                ...ssz.gloas.Builder.defaultValue(),
                pubkey: keypairs[index].publicKey.toBytes(),
                balance: 9_000_000_000,
              },
            },
          ],
          meta: {executionOptimistic: false, finalized: false},
        });
      });
      for (const tracker of trackers)
        await poll.call(tracker, 1, {slot: 32, state: toRootHex(Buffer.alloc(32)), pending: new Map()});
      expect(api.beacon.getStateBuilders).toHaveBeenCalledTimes(5);
      expect(trackers[2].getStatus()).toEqual({status: undefined, balance: undefined});
      for (const i of [0, 1, 3, 4]) expect(trackers[i].getStatus()).toEqual({status: "active", balance: 9_000_000_000});
      expect(logger.error).toHaveBeenCalledWith("Builder index differs from the assumed one, not bidding", {
        assumed: 2,
        actual: 9,
        epoch: 1,
      });
    } finally {
      await builder?.close();
      fs.rmSync(directory, {recursive: true, force: true});
    }
  });

  it("ignores staged assumptions when starting after Gloas and uses the actual registry identity", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "builder-registered-identities-"));
    const secretKey = SecretKey.fromBytes(Buffer.alloc(32, 2));
    const extra = {secretKey, publicKey: secretKey.toPublicKey()};
    const keypairs = [modules.opts.keypair, extra];
    vi.spyOn(BuilderStatusTracker.prototype, "poll").mockResolvedValue(true);
    vi.spyOn(AsyncCommitmentJournal, "start").mockImplementation(async () => {
      const journal = Object.create(AsyncCommitmentJournal.prototype) as AsyncCommitmentJournal;
      vi.spyOn(journal, "prune").mockResolvedValue();
      vi.spyOn(journal, "close").mockResolvedValue();
      return journal;
    });
    api.beacon.getGenesis.mockResolvedValue(
      mockApiResponse({
        data: {...ssz.phase0.Genesis.defaultValue(), genesisTime: Math.floor(Date.now() / 1000)},
      })
    );
    Object.assign(api, {config: {getSpec: vi.fn().mockResolvedValue(mockApiResponse({data: {}, meta: undefined}))}});
    api.node.getSyncingStatus.mockResolvedValue(
      mockApiResponse({
        data: {headSlot: 0, syncDistance: 0, isSyncing: false, isOptimistic: false, elOffline: false},
      })
    );
    api.beacon.getStateBuilders.mockImplementation(async ({builderIds}) => {
      const index = keypairs.findIndex((keypair) => toHex(keypair.publicKey.toBytes()) === builderIds?.[0]);
      expect(index).toBeGreaterThanOrEqual(0);
      return mockApiResponse({
        data: [
          {
            index,
            status: "active",
            builder: {
              ...ssz.gloas.Builder.defaultValue(),
              pubkey: keypairs[index].publicKey.toBytes(),
              balance: 9_000_000_000,
            },
          },
        ],
        meta: {executionOptimistic: false, finalized: false},
      });
    });
    let builder: Builder | undefined;
    try {
      builder = await Builder.init({
        ...modules.opts,
        commitmentDir: directory,
        assumedIdentity: {index: 98, balanceGwei: 10_000_000_000},
        payloadSource: {...modules.opts.payloadSource, supportsUpdates: true},
        bidding: {...biddingOptions, updateIntervalMs: 25},
        gossipIdentities: [
          {keypair: extra, deadlineBps: 9750, assumedIdentity: {index: 99, balanceGwei: 10_000_000_000}},
        ],
      });
      expect(api.beacon.getStateBuilders).toHaveBeenCalledTimes(2);
      expect(logger.info).toHaveBeenCalledWith(
        "Initialized staged gossip identity",
        expect.objectContaining({builderIndex: 1})
      );
      expect(logger.info).not.toHaveBeenCalledWith("Assuming builder identity until the Gloas fork", expect.anything());
    } finally {
      await builder?.close();
      fs.rmSync(directory, {recursive: true, force: true});
    }
  });

  it("forwards alternate gossip options through initialization to the bidder", async () => {
    api.beacon.getGenesis.mockResolvedValue(
      mockApiResponse({
        data: {...ssz.phase0.Genesis.defaultValue(), genesisTime: Math.floor(Date.now() / 1000)},
      })
    );
    Object.assign(api, {config: {getSpec: vi.fn().mockResolvedValue(mockApiResponse({data: {}, meta: undefined}))}});
    api.node.getSyncingStatus.mockResolvedValue(
      mockApiResponse({
        data: {headSlot: 0, syncDistance: 0, isSyncing: false, isOptimistic: false, elOffline: false},
      })
    );
    api.beacon.getStateBuilders.mockResolvedValue(
      mockApiResponse({
        data: [
          {
            index: 1,
            status: "active",
            builder: {
              ...ssz.gloas.Builder.defaultValue(),
              pubkey: modules.opts.keypair.publicKey.toBytes(),
              balance: 10_000_000_000,
            },
          },
        ],
        meta: {executionOptimistic: false, finalized: false},
      })
    );
    await expect(Builder.init({...modules.opts, bidding: {...biddingOptions, alternateGossip: true}})).rejects.toThrow(
      "ALTERNATE_GOSSIP_REQUIRES_ALTERNATE_BRANCHES"
    );
    expect(api.beacon.getStateBuilders).toHaveBeenCalled();
    expect(api.events.eventstream).not.toHaveBeenCalled();
  });

  it("releases signer ownership when initialization fails before serving offers", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "builder-startup-guard-"));
    try {
      await expect(
        Builder.init({
          ...modules.opts,
          commitmentDir: directory,
          payloadSource: {...modules.opts.payloadSource, supportsUpdates: true},
          bidding: {...biddingOptions, updateIntervalMs: 25},
          gossipIdentities: [{keypair: modules.opts.keypair, deadlineBps: 9750}],
        })
      ).rejects.toThrow("GOSSIP_STAGE_DUPLICATE_IDENTITY");
      expect(api.events.eventstream).not.toHaveBeenCalled();
      const next = await BuilderSigningGuard.acquire(directory);
      await next.close();
    } finally {
      fs.rmSync(directory, {recursive: true, force: true});
    }
  });

  it("revokes signing at shutdown but keeps ownership until pending journal work drains", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "builder-drain-guard-"));
    const guard = await BuilderSigningGuard.acquire(directory);
    modules.signingGuard = guard;
    modules.journal = Object.create(AsyncCommitmentJournal.prototype) as AsyncCommitmentJournal;
    const disk = defer<void>();
    vi.spyOn(modules.journal, "close").mockReturnValue(disk.promise);
    const builder = new Builder(modules);
    const closing = builder.close();
    try {
      expect(controller.signal.aborted).toBe(true);
      expect(() => guard.assertActive()).toThrow("BUILDER_SIGNER_OWNERSHIP_RELEASED");
      await expect(BuilderSigningGuard.acquire(directory)).rejects.toThrow("BUILDER_SIGNER_OWNERSHIP_UNAVAILABLE");
      disk.resolve();
      await closing;
      const next = await BuilderSigningGuard.acquire(directory);
      await next.close();
    } finally {
      disk.resolve();
      await closing;
      await guard.close();
      fs.rmSync(directory, {recursive: true, force: true});
    }
  });

  it("starts one shared stream after the clock and preserves slot pruning", async () => {
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    preferences.message.proposalSlot = 2;
    const dependentRoot = toRootHex(preferences.message.dependentRoot);
    modules.proposerPreferencesTracker.onProposerPreferences(preferences);
    const payload = mockBuiltPayload({slot: 0});
    const blockHash = toRootHex(payload.executionPayload.blockHash);
    modules.payloadStore.add({slot: 0, parentBlockRoot: Buffer.alloc(32), blockHash, payload});
    const clockStart = vi.spyOn(clock, "start");
    const builder = new Builder(modules);

    expect(clockStart).toHaveBeenCalledExactlyOnceWith(controller.signal);
    expect(api.events.eventstream).toHaveBeenCalledExactlyOnceWith({
      topics,
      signal: controller.signal,
      onEvent: expect.any(Function),
      onError: expect.any(Function),
      onOpen: expect.any(Function),
      onClose: expect.any(Function),
    });
    expect(clockStart.mock.invocationCallOrder[0]).toBeLessThan(api.events.eventstream.mock.invocationCallOrder[0]);
    expect(logger.verbose).toHaveBeenCalledWith("Subscribing to builder events", {topics: topics.join(",")});
    expect(controller.signal.aborted).toBe(false);

    expect(modules.payloadStore.has(blockHash)).toBe(true);
    expect(modules.proposerPreferencesTracker.get(2, dependentRoot)).toBe(preferences);
    await clock.tickSlotFns(3, controller.signal);
    expect(modules.payloadStore.has(blockHash)).toBe(false);
    expect(modules.proposerPreferencesTracker.get(2, dependentRoot)).toBeNull();
    expect(api.events.eventstream).toHaveBeenCalledOnce();

    await builder.close();
    await builder.close();
    expect(controller.signal.aborted).toBe(true);
    expect(api.events.eventstream).toHaveBeenCalledOnce();
  });

  it("refreshes preferences even while journal pruning is delayed or fails", async () => {
    modules.journal = Object.create(AsyncCommitmentJournal.prototype) as AsyncCommitmentJournal;
    const disk = defer<void>();
    vi.spyOn(modules.journal, "prune").mockReturnValue(disk.promise);
    vi.spyOn(modules.journal, "close").mockResolvedValue();
    const refresh = vi.spyOn(modules.proposerPreferencesRecovery, "refresh").mockResolvedValue();
    const builder = new Builder(modules);
    const tick = clock.tickSlotFns(1, controller.signal);
    expect(refresh).toHaveBeenCalledWith(1);
    disk.reject(Error("slow disk failed"));
    await tick;
    expect(logger.error).toHaveBeenCalledWith("Failed to prune builder commitments", {slot: 1}, expect.any(Error));
    await builder.close();
  });

  it.each([ForkName.gloas, ForkName.heze] as const)("dispatches %s block and preference events", async (version) => {
    const block = ssz[version].SignedBeaconBlock.defaultValue();
    api.beacon.getBlockV2.mockResolvedValue(
      mockApiResponse({data: block, meta: {version, executionOptimistic: false, finalized: false}})
    );
    const observed = vi.fn(async (_block: ObservedBlock) => {});
    modules.blockObserver.runOnBlock(observed);
    new Builder(modules);
    const {onEvent, signal} = api.events.eventstream.mock.calls[0][0];
    const blockRoot = toRootHex(Buffer.alloc(32, 1));

    onEvent({
      type: EventType.block,
      message: {
        slot: 0,
        block: blockRoot,
        blockHash: toRootHex(Buffer.alloc(32, 7)),
        builderIndex: modules.index,
        executionOptimistic: false,
      },
    });
    await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
    expect(observed.mock.calls[0][0].signedBid).toBe(block.message.body.signedExecutionPayloadBid);
    expect(api.beacon.getBlockV2).toHaveBeenCalledWith({blockId: blockRoot}, {signal});

    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    const root = toRootHex(preferences.message.dependentRoot);
    onEvent({type: EventType.proposerPreferences, message: {version, data: preferences}});
    expect(modules.proposerPreferencesTracker.get(0, root)).toBe(preferences);
    expect(api.events.eventstream).toHaveBeenCalledOnce();
  });

  it("fetches the proposer preferences known by the beacon node on start", async () => {
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    preferences.message.proposalSlot = 2;
    api.beacon.getProposerPreferences.mockResolvedValue(
      mockApiResponse({data: [preferences], meta: {version: ForkName.gloas}})
    );

    new Builder(modules);

    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith("Recovered proposer preferences", {
        source: "primary",
        count: 1,
        added: 1,
        ignored: 0,
      })
    );
    expect(modules.proposerPreferencesTracker.get(2, toRootHex(preferences.message.dependentRoot))).toBe(preferences);
    expect(api.beacon.getProposerPreferences).toHaveBeenCalledExactlyOnceWith(undefined, {
      signal: controller.signal,
      timeoutMs: 1000,
    });
  });

  it("starts without the proposer preferences of the beacon node if they can not be fetched", async () => {
    api.beacon.getProposerPreferences.mockRejectedValue(new Error("not found"));

    new Builder(modules);

    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith(
        "Unable to fetch proposer preferences",
        {source: "primary"},
        expect.any(Error)
      )
    );
    expect(api.events.eventstream).toHaveBeenCalledOnce();
  });

  it("polls the proposer preferences again on each slot tick", async () => {
    const builder = new Builder(modules);
    await vi.waitFor(() =>
      expect(logger.verbose).toHaveBeenCalledWith("No proposer preferences to recover", {
        source: "primary",
        count: 0,
        added: 0,
        ignored: 0,
      })
    );
    // Let the startup refresh settle so the slot tick starts a new poll instead of joining it
    await new Promise((resolve) => setTimeout(resolve));

    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    preferences.message.proposalSlot = 3;
    api.beacon.getProposerPreferences.mockResolvedValue(
      mockApiResponse({data: [preferences], meta: {version: ForkName.gloas}})
    );
    clock.currentSlot = 1;
    await clock.tickSlotFns(1, controller.signal);
    await vi.waitFor(() =>
      expect(modules.proposerPreferencesTracker.get(3, toRootHex(preferences.message.dependentRoot))).toBe(preferences)
    );
    expect(api.beacon.getProposerPreferences).toHaveBeenCalledTimes(2);

    await builder.close();
    await clock.tickSlotFns(2, controller.signal);
    expect(api.beacon.getProposerPreferences).toHaveBeenCalledTimes(2);
  });

  describe("projected registry event gate", () => {
    async function setup() {
      const pubkey = Buffer.alloc(48, 1);
      const root = Buffer.alloc(32, 3);
      modules.opts.config = getConfig(ForkName.gloas, 1);
      const meta = {executionOptimistic: false, finalized: false};
      api.beacon.getBlockHeader.mockResolvedValue(
        mockApiResponse({
          data: {header: ssz.phase0.SignedBeaconBlockHeader.defaultValue(), root, canonical: true},
          meta,
        })
      );
      api.beacon.getStateBuilders.mockResolvedValue(
        mockApiResponse({data: mockGetStateBuildersResponse(1, {pubkey, balance: 30, status: "active"}).value(), meta})
      );
      modules.forkRegistry = await ForkRegistry.load(api, ["0x" + pubkey.toString("hex")], "1", controller.signal);
      const verify = vi.spyOn(modules.forkRegistry, "verify");
      const bid = vi.spyOn(modules.bidder, "onPayloadAttributes").mockResolvedValue();
      const refresh = vi.spyOn(modules.builderStatusTracker, "fetchPaymentSnapshot").mockResolvedValue(null);
      const poll = vi.spyOn(modules.builderStatusTracker, "poll").mockResolvedValue(true);
      clock.currentSlot = SLOTS_PER_EPOCH;
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];
      function emit(slot: number) {
        const data = ssz.gloas.SSEPayloadAttributes.defaultValue();
        data.proposalSlot = slot;
        data.parentBlockRoot = root;
        onEvent({type: EventType.payloadAttributes, message: {version: ForkName.gloas, data}});
      }
      return {verify, bid, refresh, poll, emit, root};
    }
    it("blocks early, mismatched and unavailable parents until verified", async () => {
      const {verify, bid, emit, root} = await setup();
      emit(SLOTS_PER_EPOCH - 1);
      expect(verify).not.toHaveBeenCalled();
      verify.mockRejectedValueOnce(Error("FORK_REGISTRY_MISMATCH"));
      emit(SLOTS_PER_EPOCH);
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());
      expect(bid).not.toHaveBeenCalled();
      emit(SLOTS_PER_EPOCH);
      await vi.waitFor(() => expect(bid).toHaveBeenCalledOnce());
      expect(verify).toHaveBeenCalledWith(toRootHex(root), expect.any(Function));
    });
    it("keeps checking the selected Fulu parent after a missed fork slot", async () => {
      const {emit, verify, bid, refresh} = await setup();
      emit(SLOTS_PER_EPOCH + 1);
      await vi.waitFor(() => expect(bid).toHaveBeenCalledOnce());
      expect(refresh).toHaveBeenCalledOnce();
      expect(verify).toHaveBeenCalledOnce();
    });
    it("joins an overlapping Fulu epoch read and refreshes the Gloas state before dispatch", async () => {
      const {emit, verify, bid, refresh, poll, root} = await setup();
      let release!: (value: null) => void;
      const blocked = new Promise<null>((resolve) => {
        release = resolve;
      });
      refresh
        .mockReturnValueOnce(blocked)
        .mockResolvedValue({slot: SLOTS_PER_EPOCH, state: toRootHex(root), pending: new Map()});
      const epoch = clock.tickEpochFns(1, controller.signal);
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      emit(SLOTS_PER_EPOCH + 1);
      expect(bid).not.toHaveBeenCalled();
      release(null);
      await epoch;
      await vi.waitFor(() => expect(bid).toHaveBeenCalledOnce());
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(poll).toHaveBeenCalledOnce();
      expect(verify).not.toHaveBeenCalled();
    });
    it("drops a proposal that expired during a successful registry poll", async () => {
      const {emit, bid, refresh, poll, root} = await setup();
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      refresh.mockImplementationOnce(async () => {
        await blocked;
        return {slot: SLOTS_PER_EPOCH, state: toRootHex(root), pending: new Map()};
      });
      emit(SLOTS_PER_EPOCH + 1);
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      clock.currentSlot = SLOTS_PER_EPOCH + 2;
      release();
      await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
      expect(bid).not.toHaveBeenCalled();
    });
    it("refuses a failed poll and projection then recovers on the next event", async () => {
      const {emit, verify, bid, refresh, root} = await setup();
      verify.mockRejectedValueOnce(Error("GLOAS_PROJECTION_UNAVAILABLE"));
      emit(SLOTS_PER_EPOCH + 1);
      await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
      expect(bid).not.toHaveBeenCalled();
      refresh.mockResolvedValue({slot: SLOTS_PER_EPOCH, state: toRootHex(root), pending: new Map()});
      emit(SLOTS_PER_EPOCH + 1);
      await vi.waitFor(() => expect(bid).toHaveBeenCalledOnce());
      expect(verify).toHaveBeenCalledOnce();
    });
  });

  it("dispatches payload attributes to the bidder and observed blocks to the revealer", async () => {
    const onPayloadAttributes = vi.spyOn(modules.bidder, "onPayloadAttributes").mockResolvedValue();
    const onBlock = vi.spyOn(modules.revealer, "onBlock").mockResolvedValue();
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    api.beacon.getBlockV2.mockResolvedValue(
      mockApiResponse({data: block, meta: {version: ForkName.gloas, executionOptimistic: false, finalized: false}})
    );
    new Builder(modules);
    const {onEvent} = api.events.eventstream.mock.calls[0][0];

    const payloadAttributes = {version: ForkName.gloas, data: ssz.gloas.SSEPayloadAttributes.defaultValue()};
    onEvent({type: EventType.payloadAttributes, message: payloadAttributes});
    expect(onPayloadAttributes).toHaveBeenCalledExactlyOnceWith(payloadAttributes);

    const blockRoot = toRootHex(Buffer.alloc(32, 1));
    onEvent({
      type: EventType.block,
      message: {
        slot: 0,
        block: blockRoot,
        blockHash: toRootHex(Buffer.alloc(32, 7)),
        builderIndex: modules.index,
        executionOptimistic: false,
      },
    });
    await vi.waitFor(() => expect(onBlock).toHaveBeenCalledOnce());
    expect(onBlock.mock.calls[0][0]).toMatchObject({
      blockRoot,
      slot: 0,
      signedBid: block.message.body.signedExecutionPayloadBid,
    });
  });

  describe("block event filtering", () => {
    const blockEvent = (slot: number, builderIndex: number) =>
      ({
        type: EventType.block,
        message: {
          slot,
          block: toRootHex(Buffer.alloc(32, slot)),
          blockHash: toRootHex(Buffer.alloc(32, 7)),
          builderIndex,
          executionOptimistic: false,
        },
      }) as const;

    it("does not fetch a block of another builder in a slot without own bid", () => {
      const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent").mockResolvedValue();
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];

      onEvent(blockEvent(1, modules.index + 1));

      expect(processBlock).not.toHaveBeenCalled();
    });

    it("does not fetch a self-built block in a slot without own bid", () => {
      const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent").mockResolvedValue();
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];

      onEvent(blockEvent(1, BUILDER_INDEX_SELF_BUILD));

      expect(processBlock).not.toHaveBeenCalled();
    });

    it("fetches a self-built block in a slot with own bid", () => {
      const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent").mockResolvedValue();
      const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
      signedBid.message.slot = 1;
      modules.ledger.recordBid({
        slot: signedBid.message.slot,
        parentBlockHash: toRootHex(signedBid.message.parentBlockHash),
        parentBlockRoot: toRootHex(signedBid.message.parentBlockRoot),
        blockHash: toRootHex(signedBid.message.blockHash),
        valueGwei: signedBid.message.value,
        signedBidRoot: toRootHex(Buffer.alloc(32, 5)),
      });
      new Builder(modules);
      const {onEvent, signal} = api.events.eventstream.mock.calls[0][0];

      const event = blockEvent(1, BUILDER_INDEX_SELF_BUILD);
      onEvent(event);

      expect(processBlock).toHaveBeenCalledExactlyOnceWith(event.message, signal);
    });

    it("fetches a block of another builder in a slot with own bid", () => {
      const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent").mockResolvedValue();
      const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
      signedBid.message.slot = 1;
      modules.ledger.recordBid({
        slot: signedBid.message.slot,
        parentBlockHash: toRootHex(signedBid.message.parentBlockHash),
        parentBlockRoot: toRootHex(signedBid.message.parentBlockRoot),
        blockHash: toRootHex(signedBid.message.blockHash),
        valueGwei: signedBid.message.value,
        signedBidRoot: toRootHex(Buffer.alloc(32, 5)),
      });
      new Builder(modules);
      const {onEvent, signal} = api.events.eventstream.mock.calls[0][0];

      const event = blockEvent(1, modules.index + 1);
      onEvent(event);

      expect(processBlock).toHaveBeenCalledExactlyOnceWith(event.message, signal);
    });

    it("fetches a block that selected our builder even without a recorded bid", () => {
      const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent").mockResolvedValue();
      new Builder(modules);
      const {onEvent, signal} = api.events.eventstream.mock.calls[0][0];

      const event = blockEvent(1, modules.index);
      onEvent(event);

      expect(processBlock).toHaveBeenCalledExactlyOnceWith(event.message, signal);
    });
  });

  it("tracks announced heads", () => {
    new Builder(modules);
    const {onEvent} = api.events.eventstream.mock.calls[0][0];

    const head = {
      slot: 1,
      block: toRootHex(Buffer.alloc(32, 1)),
      state: toRootHex(Buffer.alloc(32, 2)),
      payloadStatus: "empty" as const,
      epochTransition: false,
      currentEpochDependentRoot: toRootHex(Buffer.alloc(32, 3)),
      nextEpochDependentRoot: toRootHex(Buffer.alloc(32, 4)),
      executionOptimistic: false,
    };
    onEvent({type: EventType.headV2, message: {version: ForkName.gloas, data: head}});
    expect(modules.headTracker.getDependentRoot(head.block, 1)).toBe(head.currentEpochDependentRoot);
    expect(modules.headTracker.getDependentRoot(head.block, SLOTS_PER_EPOCH)).toBe(head.nextEpochDependentRoot);
  });

  it("keeps local wins until a pinned state poll succeeds, then charges state payments and withdrawals", async () => {
    const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    signedBid.message.slot = 1;
    signedBid.message.parentBlockHash = Buffer.alloc(32, 2);
    signedBid.message.parentBlockRoot = Buffer.alloc(32, 3);
    signedBid.message.blockHash = Buffer.alloc(32, 4);
    signedBid.message.value = 5;
    const bid = modules.ledger.recordBid({
      slot: signedBid.message.slot,
      parentBlockHash: toRootHex(signedBid.message.parentBlockHash),
      parentBlockRoot: toRootHex(signedBid.message.parentBlockRoot),
      blockHash: toRootHex(signedBid.message.blockHash),
      valueGwei: signedBid.message.value,
      signedBidRoot: toRootHex(Buffer.alloc(32, 5)),
    });
    modules.ledger.recordWin(bid, toRootHex(Buffer.alloc(32, 6)));
    new Builder(modules);

    await clock.tickSlotFns(bid.slot + 3 * SLOTS_PER_EPOCH, controller.signal);
    expect(modules.ledger.getUnsettledValueGwei(0)).toBe(signedBid.message.value);

    const header = ssz.phase0.SignedBeaconBlockHeader.defaultValue();
    header.message.slot = 96;
    header.message.stateRoot = Buffer.alloc(32, 99);
    const stateId = toRootHex(header.message.stateRoot);
    api.beacon.getBlockHeader.mockResolvedValue(
      mockApiResponse({
        data: {header, root: Buffer.alloc(32), canonical: true},
        meta: {executionOptimistic: false, finalized: false},
      })
    );
    api.beacon.getStateBuilders.mockResolvedValue(mockGetStateBuildersResponse(modules.index, {balance: 100}));
    mockPendingPayments(api, {
      payments: [
        [1, 5],
        [2, 30],
        [1, 8],
      ],
      withdrawals: [
        [1, 7],
        [0, 2],
      ],
    });
    api.beacon.getBuilderPendingWithdrawals.mockRejectedValueOnce(Error("offline"));
    await clock.tickEpochFns(3, controller.signal);
    expect(modules.ledger.getUnsettledValueGwei(0)).toBe(5);
    await clock.tickSlotFns(98, controller.signal);
    await vi.waitFor(() => expect(modules.ledger.getUnsettledValueGwei(0)).toBe(0));
    expect(api.beacon.getBuilderPendingPayments).toHaveBeenCalledWith({stateId});
    expect(api.beacon.getBuilderPendingWithdrawals).toHaveBeenCalledWith({stateId});
    expect(api.beacon.getStateBuilders).toHaveBeenCalledWith({stateId, builderIds: [modules.index]});
    expect(modules.builderStatusTracker.getBiddingStatus().balance).toBe(80);
    await clock.tickSlotFns(99, controller.signal);
    expect(modules.ledger.getBidsForSlot(bid.slot)).toEqual([]);
  });

  it("does not block preferences while a block consumer is pending", async () => {
    const pending = defer<void>();
    const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent").mockReturnValue(pending.promise);
    new Builder(modules);
    const {onEvent} = api.events.eventstream.mock.calls[0][0];
    onEvent({
      type: EventType.block,
      message: {slot: 0, block: toRootHex(Buffer.alloc(32)), executionOptimistic: false},
    });
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    onEvent({type: EventType.proposerPreferences, message: {version: ForkName.gloas, data: preferences}});

    expect(processBlock).toHaveBeenCalledOnce();
    expect(modules.proposerPreferencesTracker.get(0, toRootHex(preferences.message.dependentRoot))).toBe(preferences);
    pending.resolve(undefined);
    await pending.promise;
  });

  it("isolates a rejected block handler from preference delivery", async () => {
    const error = Error("block consumer failed");
    vi.spyOn(modules.blockObserver, "processBlockEvent").mockRejectedValueOnce(error);
    new Builder(modules);
    const {onEvent} = api.events.eventstream.mock.calls[0][0];
    onEvent({
      type: EventType.block,
      message: {slot: 0, block: toRootHex(Buffer.alloc(32)), executionOptimistic: false},
    });
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    onEvent({type: EventType.proposerPreferences, message: {version: ForkName.gloas, data: preferences}});

    expect(modules.proposerPreferencesTracker.get(0, toRootHex(preferences.message.dependentRoot))).toBe(preferences);
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith("Failed to process builder event", {eventType: EventType.block}, error)
    );
    expect(api.events.eventstream).toHaveBeenCalledOnce();
  });

  it("isolates a throwing preference handler and accepts the next event", () => {
    const error = Error("preference consumer failed");
    vi.spyOn(modules.proposerPreferencesTracker, "onProposerPreferences").mockImplementationOnce(() => {
      throw error;
    });
    new Builder(modules);
    const {onEvent} = api.events.eventstream.mock.calls[0][0];
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    const event = {type: EventType.proposerPreferences, message: {version: ForkName.gloas, data: preferences}} as const;
    onEvent(event);
    onEvent(event);

    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to process builder event",
      {eventType: EventType.proposerPreferences},
      error
    );
    expect(modules.proposerPreferencesTracker.get(0, toRootHex(preferences.message.dependentRoot))).toBe(preferences);
  });

  describe("missing payload attributes", () => {
    const headEvent = (slot: number) =>
      ({
        type: EventType.headV2,
        message: {
          version: ForkName.gloas,
          data: {
            slot,
            block: toRootHex(Buffer.alloc(32, slot)),
            state: toRootHex(Buffer.alloc(32, 2)),
            payloadStatus: "empty",
            epochTransition: false,
            currentEpochDependentRoot: toRootHex(Buffer.alloc(32, 3)),
            nextEpochDependentRoot: toRootHex(Buffer.alloc(32, 4)),
            executionOptimistic: false,
          },
        },
      }) as const;
    const payloadAttributesEvent = (proposalSlot: number) => {
      const data = ssz.gloas.SSEPayloadAttributes.defaultValue();
      data.proposalSlot = proposalSlot;
      return {type: EventType.payloadAttributes, message: {version: ForkName.gloas, data}} as const;
    };
    const warning = "Not receiving payload attributes from the beacon node";
    /** Other warnings are logged as well, e.g. if the proposer preferences can not be fetched on connection */
    const warnings = () => logger.warn.mock.calls.filter(([message]) => message.startsWith(warning));

    it("does not warn for an assumed identity before Gloas attributes are due", () => {
      modules.opts.config = {...modules.opts.config, GLOAS_FORK_EPOCH: 10};
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];
      for (let slot = 1; slot < 10; slot++) onEvent(headEvent(slot));
      expect(warnings()).toHaveLength(0);
      const forkSlot = 10 * SLOTS_PER_EPOCH;
      onEvent(headEvent(forkSlot - 1));
      onEvent(headEvent(forkSlot));
      onEvent(headEvent(forkSlot + 1));
      expect(warnings()).toHaveLength(1);
    });

    it("warns once when heads are announced without payload attributes", () => {
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];

      onEvent(headEvent(1));
      onEvent(headEvent(2));
      // The same slot announced again does not count
      onEvent(headEvent(2));
      expect(warnings()).toHaveLength(0);

      onEvent(headEvent(3));
      expect(warnings()).toEqual([
        [expect.stringContaining("proper settings"), {headSlot: 3, slotsWithoutPayloadAttributes: 3}],
      ]);

      onEvent(headEvent(4));
      onEvent(headEvent(5));
      onEvent(headEvent(6));
      expect(warnings()).toHaveLength(1);
    });

    it("does not warn while payload attributes are emitted for every slot", () => {
      vi.spyOn(modules.bidder, "onPayloadAttributes").mockResolvedValue();
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];

      // Payload attributes of the first head were emitted before connecting
      onEvent(headEvent(1));
      for (let slot = 2; slot <= 8; slot++) {
        onEvent(payloadAttributesEvent(slot));
        onEvent(headEvent(slot));
      }
      expect(warnings()).toHaveLength(0);
    });

    it("does not count heads of past slots announced while the beacon node catches up", () => {
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];
      clock.currentSlot = 10;

      for (let slot = 1; slot <= 9; slot++) onEvent(headEvent(slot));
      expect(warnings()).toHaveLength(0);

      for (let slot = 10; slot <= 12; slot++) {
        clock.currentSlot = slot;
        onEvent(headEvent(slot));
      }
      expect(warnings()).toHaveLength(1);
    });

    it("starts counting again when the event stream reconnects", () => {
      new Builder(modules);
      const {onEvent, onOpen} = api.events.eventstream.mock.calls[0][0];

      onEvent(headEvent(1));
      onEvent(headEvent(2));
      onOpen?.();
      onEvent(headEvent(3));
      onEvent(headEvent(4));
      expect(warnings()).toHaveLength(0);

      onEvent(headEvent(5));
      expect(warnings()).toHaveLength(1);
    });

    it("does not warn again after a reconnect while payload attributes are still missing", () => {
      new Builder(modules);
      const {onEvent, onOpen} = api.events.eventstream.mock.calls[0][0];

      for (let slot = 1; slot <= 3; slot++) onEvent(headEvent(slot));
      expect(warnings()).toHaveLength(1);

      onOpen?.();
      for (let slot = 4; slot <= 9; slot++) onEvent(headEvent(slot));
      expect(warnings()).toHaveLength(1);
    });

    it("warns again if payload attributes stop after they were received", () => {
      vi.spyOn(modules.bidder, "onPayloadAttributes").mockResolvedValue();
      new Builder(modules);
      const {onEvent} = api.events.eventstream.mock.calls[0][0];

      for (let slot = 1; slot <= 3; slot++) onEvent(headEvent(slot));
      expect(warnings()).toHaveLength(1);

      onEvent(payloadAttributesEvent(4));
      onEvent(headEvent(4));
      for (let slot = 5; slot <= 7; slot++) onEvent(headEvent(slot));
      expect(warnings()).toHaveLength(2);
    });
  });

  it("ignores unrelated topics", () => {
    const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent");
    const trackPreferences = vi.spyOn(modules.proposerPreferencesTracker, "onProposerPreferences");
    new Builder(modules);
    api.events.eventstream.mock.calls[0][0].onEvent({
      type: EventType.blockGossip,
      message: {slot: 0, block: toRootHex(Buffer.alloc(32))},
    });
    expect(processBlock).not.toHaveBeenCalled();
    expect(trackPreferences).not.toHaveBeenCalled();
  });

  it("does not subscribe when already aborted", () => {
    controller.abort();
    new Builder(modules);
    expect(api.events.eventstream).not.toHaveBeenCalled();
  });

  it("ignores both topics after shutdown", async () => {
    const processBlock = vi.spyOn(modules.blockObserver, "processBlockEvent");
    const trackPreferences = vi.spyOn(modules.proposerPreferencesTracker, "onProposerPreferences");
    const builder = new Builder(modules);
    const {onEvent, signal} = api.events.eventstream.mock.calls[0][0];
    await builder.close();
    onEvent({
      type: EventType.block,
      message: {slot: 0, block: toRootHex(Buffer.alloc(32)), executionOptimistic: false},
    });
    onEvent({
      type: EventType.proposerPreferences,
      message: {version: ForkName.gloas, data: ssz.gloas.SignedProposerPreferences.defaultValue()},
    });

    expect(signal.aborted).toBe(true);
    expect(processBlock).not.toHaveBeenCalled();
    expect(trackPreferences).not.toHaveBeenCalled();
    expect(api.beacon.getBlockV2).not.toHaveBeenCalled();
  });

  it("logs a stream error and continues delivery", () => {
    new Builder(modules);
    const {onError, onEvent} = api.events.eventstream.mock.calls[0][0];
    const error = Error("connection interrupted");
    onError?.(error);
    const preferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    onEvent({type: EventType.proposerPreferences, message: {version: ForkName.gloas, data: preferences}});

    expect(logger.error).toHaveBeenCalledWith("Failed to receive builder event", {topics: topics.join(",")}, error);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(modules.proposerPreferencesTracker.get(0, toRootHex(preferences.message.dependentRoot))).toBe(preferences);
    expect(api.events.eventstream).toHaveBeenCalledOnce();
  });

  it("distinguishes terminal closure from shutdown", async () => {
    const builder = new Builder(modules);
    const {onClose, onError} = api.events.eventstream.mock.calls[0][0];
    onClose?.();
    expect(logger.error).toHaveBeenCalledWith("Builder event stream closed unexpectedly", {topics: topics.join(",")});

    logger.error.mockClear();
    await builder.close();
    onClose?.();
    onError?.(Error("aborted"));
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.verbose).toHaveBeenCalledWith("Closed builder event stream", {topics: topics.join(",")});
    expect(api.events.eventstream).toHaveBeenCalledOnce();
  });

  it("reports subscription failure without an unhandled rejection", async () => {
    const error = Error("subscription failed");
    api.events.eventstream.mockRejectedValue(error);
    new Builder(modules);
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        "Failed to subscribe to builder events",
        {topics: topics.join(",")},
        error
      )
    );
  });

  it("does not report a pending subscription failure after shutdown", async () => {
    const pending = defer<Awaited<ReturnType<typeof api.events.eventstream>>>();
    api.events.eventstream.mockReturnValue(pending.promise);
    const builder = new Builder(modules);
    await builder.close();
    pending.reject(Error("closed during setup"));
    await pending.promise.catch(() => {});
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("does not warn when a block handler is aborted during shutdown", async () => {
    const pending = defer<void>();
    vi.spyOn(modules.blockObserver, "processBlockEvent").mockReturnValue(pending.promise);
    const builder = new Builder(modules);
    api.events.eventstream.mock.calls[0][0].onEvent({
      type: EventType.block,
      message: {slot: 0, block: toRootHex(Buffer.alloc(32)), executionOptimistic: false},
    });
    await builder.close();
    pending.reject(new ErrorAborted("block consumer"));
    await pending.promise.catch(() => {});
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});
