import path from "node:path";
import {ApiClient, routes} from "@lodestar/api";
import {ChainForkConfig, assertEqualParams, createBeaconConfig} from "@lodestar/config";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {Clock, ClockOptions, IClock} from "@lodestar/state-transition";
import {BuilderIndex, Epoch, ExecutionAddress, Slot} from "@lodestar/types";
import {Logger, fromHex, isErrorAborted, toHex, toRootHex} from "@lodestar/utils";
import {BuilderBidStreamApi, getBuilderBidStreamApi} from "./api/bidStream.js";
import {BuilderApi, BuilderApiOptions, getBuilderApi} from "./api/impl.js";
import {defaultOptions} from "./defaults.js";
import {ForkRegistry} from "./forkRegistry.js";
import {waitForGenesis} from "./genesis.js";
import {AssumedBuilderIdentity, resolveBuilderIdentity, resolveGossipBuilderIdentity} from "./identity.js";
import {Metrics} from "./metrics.js";
import {logNodeVersion, waitForNodeReady} from "./readiness.js";
import {AsyncCommitmentJournal} from "./services/asyncCommitmentJournal.js";
import {Bidder, BidderOptions} from "./services/bidder.js";
import {BidLedger} from "./services/bidLedger.js";
import {ProportionalBidPolicy, ProportionalBidPolicyOpts} from "./services/bidPolicy.js";
import {BidPublisher} from "./services/bidPublisher.js";
import {BidSelector} from "./services/bidSelector.js";
import {BidStore} from "./services/bidStore.js";
import {BlockObserver} from "./services/blockObserver.js";
import {BuilderSigner, Keypair} from "./services/builderSigner.js";
import {BuilderSigningGuard} from "./services/builderSigningGuard.js";
import {BuilderStatusTracker} from "./services/builderStatusTracker.js";
import {CommitmentJournal} from "./services/commitmentJournal.js";
import {PAYLOAD_RETENTION_SLOTS} from "./services/commitmentLimits.js";
import {EnvelopePublisher} from "./services/envelopePublisher.js";
import {
  GossipStage,
  MAX_ADDITIONAL_GOSSIP_IDENTITIES,
  assertGossipJournalsConfigured,
  gossipJournalDirectory,
  validateGossipStages,
} from "./services/gossipStages.js";
import {HeadTracker} from "./services/headTracker.js";
import {OrderExposure} from "./services/orderExposure.js";
import {isOrderOfferAllowed} from "./services/orderMetadata.js";
import {PayloadOrchestrator} from "./services/payloadOrchestrator.js";
import {PayloadSource} from "./services/payloadSource.js";
import {PayloadStore} from "./services/payloadStore.js";
import {ProposerDutiesTracker} from "./services/proposerDutiesTracker.js";
import {ProposerPreferencesCache} from "./services/proposerPreferencesCache.js";
import {ProposerPreferencesRecovery, ProposerPreferencesSource} from "./services/proposerPreferencesRecovery.js";
import {ProposerPreferencesTracker} from "./services/proposerPreferencesTracker.js";
import {Revealer, RevealerOptions} from "./services/revealer.js";

export type BuilderModules = {
  opts: BuilderOptions;
  builderSigner: BuilderSigner;
  blockObserver: BlockObserver;
  builderStatusTracker: BuilderStatusTracker;
  proposerPreferencesTracker: ProposerPreferencesTracker;
  proposerPreferencesRecovery: ProposerPreferencesRecovery;
  headTracker: HeadTracker;
  clock: IClock;
  index: BuilderIndex;
  payloadStore: PayloadStore;
  bidStore: BidStore;
  ledger: BidLedger;
  bidder: Bidder;
  revealer: Revealer;
  builderApi: BuilderApi | null;
  builderBidStreamApi?: BuilderBidStreamApi | null;
  journal?: AsyncCommitmentJournal;
  signingGuard?: BuilderSigningGuard;
  preferencesCache?: ProposerPreferencesCache;
  gossipIdentities?: GossipIdentity[];
  forkRegistry?: ForkRegistry;
};

type GossipIdentity = {
  stage: GossipStage;
  builderStatusTracker: BuilderStatusTracker;
  revealer: Revealer;
  journal?: AsyncCommitmentJournal;
};

export type BuilderOptions = {
  logger: Logger;
  config: ChainForkConfig;
  keypair: Keypair;
  /** Additional identities, each used once per parent at its scheduled gossip time. */
  gossipIdentities?: {keypair: Keypair; deadlineBps: number; assumedIdentity?: AssumedBuilderIdentity}[];
  abortController: AbortController;
  api: ApiClient;
  clock?: ClockOptions;
  /** Fee recipient of built payloads, receives priority fees and MEV */
  executionFeeRecipient: ExecutionAddress;
  metrics: Metrics | null;
  /** Execution client that builds the payloads */
  payloadSource: PayloadSource;
  bidding: BidderOptions &
    ProportionalBidPolicyOpts & {
      /** Maximum time in milliseconds to wait for payload retrieval at the bid deadline */
      getPayloadTimeout: number;
    };
  reveal: Omit<RevealerOptions, "cutoffBps"> & {
    /** Defaults to PAYLOAD_ATTESTATION_DUE_BPS of the network */
    cutoffBps?: number;
    /** Timeout in milliseconds of requests to the beacon node, limits a single attempt to publish the envelope */
    requestTimeout?: number;
  };
  /** The builder API is only served if set */
  builderApi?: BuilderApiOptions;
  /** Single-owner directory for durable Gloas bids, payloads and reveal conflicts. */
  commitmentDir?: string;
  proposerPreferences?: {
    /** Trusted beacon nodes on the same network whose pools are polled for preferences `api` missed */
    sources: ProposerPreferencesSource[];
    /** Deadline per poll in milliseconds, defaults to 1000 */
    timeoutMs?: number;
  };
  /** Identity to use before the Gloas fork, see {@link AssumedBuilderIdentity} */
  assumedIdentity?: AssumedBuilderIdentity;
  projectBuilderIndices?: string;
};

// Warn once the beacon node announced heads of this many consecutive slots without emitting the payload attributes
// to build on them. More than one slot as the attributes of the first head after connecting are emitted before it.
const MISSING_PAYLOAD_ATTRIBUTES_WARN_SLOTS = 3;

/**
 * Main class for the Builder client.
 */
export class Builder {
  readonly orderExposure: OrderExposure;
  readonly builderSigner: BuilderSigner;
  readonly proposerPreferencesTracker: ProposerPreferencesTracker;
  readonly headTracker: HeadTracker;
  readonly builderApi: BuilderApi | null;
  readonly builderBidStreamApi: BuilderBidStreamApi | null;
  private readonly proposerPreferencesRecovery: ProposerPreferencesRecovery;
  private readonly blockObserver: BlockObserver;
  private readonly builderStatusTracker: BuilderStatusTracker;
  private statusPoll?: Promise<void>;
  private builderStatusStale = false;
  private readonly controller: AbortController;
  private readonly clock: IClock;
  private readonly index: BuilderIndex;
  private readonly logger: Logger;
  private readonly executionFeeRecipient: ExecutionAddress;
  private readonly payloadStore: PayloadStore;
  private readonly bidStore: BidStore;
  private readonly ledger: BidLedger;
  private readonly bidder: Bidder;
  private readonly revealer: Revealer;
  private readonly journal?: AsyncCommitmentJournal;
  private readonly signingGuard?: BuilderSigningGuard;
  private readonly preferencesCache?: ProposerPreferencesCache;
  private readonly gossipIdentities: GossipIdentity[];
  private readonly firstBuildSlot: Slot;
  private forkRegistry?: ForkRegistry;
  private latestHeadSlot: Slot | null = null;
  private headSlotsWithoutPayloadAttributes = 0;
  private missingPayloadAttributesWarned = false;

  constructor({
    opts,
    builderSigner,
    blockObserver,
    builderStatusTracker,
    proposerPreferencesTracker,
    proposerPreferencesRecovery,
    headTracker,
    clock,
    index,
    payloadStore,
    bidStore,
    ledger,
    bidder,
    revealer,
    builderApi,
    builderBidStreamApi = null,
    journal,
    signingGuard,
    preferencesCache,
    forkRegistry,
    gossipIdentities = [],
  }: BuilderModules) {
    this.orderExposure = new OrderExposure([journal, ...gossipIdentities.map((identity) => identity.journal)]);
    this.builderSigner = builderSigner;
    this.blockObserver = blockObserver;
    this.builderStatusTracker = builderStatusTracker;
    this.proposerPreferencesTracker = proposerPreferencesTracker;
    this.proposerPreferencesRecovery = proposerPreferencesRecovery;
    this.headTracker = headTracker;
    this.forkRegistry = forkRegistry;
    this.firstBuildSlot = opts.config.GLOAS_FORK_EPOCH * SLOTS_PER_EPOCH;
    this.clock = clock;
    this.controller = opts.abortController;
    this.logger = opts.logger;
    this.index = index;
    this.payloadStore = payloadStore;
    this.bidStore = bidStore;
    this.ledger = ledger;
    this.bidder = bidder;
    this.revealer = revealer;
    this.builderApi = builderApi;
    this.builderBidStreamApi = builderBidStreamApi;
    this.journal = journal;
    this.signingGuard = signingGuard;
    this.preferencesCache = preferencesCache;
    this.gossipIdentities = gossipIdentities;

    this.executionFeeRecipient = opts.executionFeeRecipient;

    this.blockObserver.runOnBlock((block) => this.revealer.onBlock(block));
    for (const identity of gossipIdentities) {
      this.blockObserver.runOnBlock((block) => identity.revealer.onBlock(block));
    }
    this.clock.runEverySlot(async (slot) => this.onSlot(slot));
    this.builderStatusStale = [
      builderStatusTracker,
      ...gossipIdentities.map((identity) => identity.builderStatusTracker),
    ].some((tracker) => tracker.getStatus().balance === undefined);
    this.clock.runEveryEpoch((epoch) => this.pollBuilderStatus(epoch));
    this.clock.start(this.controller.signal);
    this.subscribeToEvents(opts.api);
    if (journal) void this.recoverHead(opts.api);
    void this.refreshPreferences(this.clock.getCurrentSlot());

    this.logger.info("Builder client initialized", {
      index: this.index,
      executionFeeRecipient: toHex(this.executionFeeRecipient),
      payloadSource: opts.payloadSource.id,
      proposerPreferencesSources: this.proposerPreferencesRecovery.getSourceIds().join(","),
      shareBps: opts.bidding.shareBps,
      deadlineBps: opts.bidding.deadlineBps,
    });
  }

  static async init(opts: BuilderOptions): Promise<Builder> {
    const signingGuard = opts.commitmentDir ? await BuilderSigningGuard.acquire(opts.commitmentDir) : undefined;
    const startupJournals: AsyncCommitmentJournal[] = [];
    try {
      return await Builder.initOwned(opts, signingGuard, startupJournals);
    } catch (error) {
      signingGuard?.revoke();
      await Promise.allSettled(startupJournals.map((journal) => journal.close()));
      await signingGuard?.close();
      throw error;
    }
  }

  private static async initOwned(
    opts: BuilderOptions,
    signingGuard: BuilderSigningGuard | undefined,
    startupJournals: AsyncCommitmentJournal[]
  ): Promise<Builder> {
    const {api, logger} = opts;
    const additional = opts.gossipIdentities ?? [];
    if (additional.length > MAX_ADDITIONAL_GOSSIP_IDENTITIES) throw Error("GOSSIP_STAGE_LIMIT");
    if (additional.length && !opts.commitmentDir) throw Error("GOSSIP_STAGES_REQUIRE_COMMITMENT_DIRECTORY");
    if (
      additional.length &&
      (!opts.payloadSource.supportsUpdates || !(opts.bidding.updateIntervalMs && opts.bidding.updateIntervalMs > 0))
    )
      throw Error("GOSSIP_STAGES_REQUIRE_PAYLOAD_UPDATES");
    const pubkeys = new Set([toHex(opts.keypair.publicKey.toBytes())]);
    for (const entry of additional) {
      const pubkey = toHex(entry.keypair.publicKey.toBytes());
      if (pubkeys.has(pubkey)) throw Error("GOSSIP_STAGE_DUPLICATE_IDENTITY");
      pubkeys.add(pubkey);
    }
    validateGossipStages(
      {builderIndex: 0, deadlineBps: opts.bidding.deadlineBps},
      additional.map((item, i) => ({builderIndex: i + 1, deadlineBps: item.deadlineBps})),
      opts.bidding.updateCutoffBps ?? 1000
    );
    const genesis = await waitForGenesis(api, logger, opts.abortController.signal);
    logger.info("Genesis fetched from the beacon node", {
      genesisValidatorsRoot: toRootHex(genesis.genesisValidatorsRoot),
    });

    const specRes = await api.config.getSpec();
    assertEqualParams(opts.config, specRes.value());
    logger.info("Verified connected beacon node and builder have the same config");

    const config = createBeaconConfig(opts.config, genesis.genesisValidatorsRoot);
    const assertCanSign = signingGuard ? () => signingGuard.assertActive() : undefined;
    const builderSigner = new BuilderSigner(config, opts.keypair, assertCanSign);

    await waitForNodeReady(api, logger, opts.abortController.signal);
    await logNodeVersion(api, logger);

    const clock = new Clock(config, logger, {genesisTime: Number(genesis.genesisTime), ...opts.clock});

    const preFork = clock.getCurrentEpoch() < config.GLOAS_FORK_EPOCH;
    if (
      opts.projectBuilderIndices !== undefined &&
      (opts.assumedIdentity || additional.some((id) => id.assumedIdentity))
    ) {
      throw Error("FORK_REGISTRY_MIXED_ASSUMPTIONS");
    }
    const forkRegistry =
      preFork && opts.projectBuilderIndices !== undefined
        ? await ForkRegistry.load(api, Array.from(pubkeys), opts.projectBuilderIndices, opts.abortController.signal)
        : undefined;
    const assumed = preFork
      ? (forkRegistry?.identities.get(builderSigner.getPubkeyHex()) ?? opts.assumedIdentity)
      : undefined;
    const identity = await resolveBuilderIdentity(
      api,
      logger,
      builderSigner.getPubkeyHex(),
      opts.abortController.signal,
      clock,
      config,
      assumed
    );
    const index = identity.index;

    const builderStatusTracker = new BuilderStatusTracker(
      api,
      logger,
      index,
      opts.metrics,
      assumed ? {status: identity.status, balance: identity.builder.balance} : undefined,
      assumed !== undefined ? builderSigner.getPubkeyHex() : undefined
    );
    const blockObserver = new BlockObserver(config, logger, api);
    const proposerPreferencesTracker = new ProposerPreferencesTracker();
    const headTracker = new HeadTracker();
    const proposerPreferencesRecovery = new ProposerPreferencesRecovery(
      {config, logger, tracker: proposerPreferencesTracker, metrics: opts.metrics, signal: opts.abortController.signal},
      {
        primary: {id: "primary", api},
        additional: opts.proposerPreferences?.sources ?? [],
        genesisValidatorsRoot: toRootHex(genesis.genesisValidatorsRoot),
        genesisTime: Number(genesis.genesisTime),
        timeoutMs: opts.proposerPreferences?.timeoutMs ?? defaultOptions.proposerPreferences.timeoutMs,
      }
    );

    if (opts.commitmentDir)
      assertGossipJournalsConfigured(
        opts.commitmentDir,
        new Set(additional.map(({keypair}) => toHex(keypair.publicKey.toBytes()))),
        clock.getCurrentSlot()
      );
    const payloadStore = new PayloadStore();
    const bidStore = new BidStore();
    const ledger = new BidLedger();
    let journal: AsyncCommitmentJournal | undefined;
    let preferencesCache: ProposerPreferencesCache | undefined;
    if (opts.commitmentDir) {
      const identity = {
        genesisValidatorsRoot: toRootHex(genesis.genesisValidatorsRoot),
        pubkey: builderSigner.getPubkeyHex(),
      };
      const recovery = new CommitmentJournal(opts.commitmentDir, identity, clock.getCurrentSlot());
      const recovered = recovery.recover(clock.getCurrentSlot(), payloadStore, bidStore, ledger);
      preferencesCache = new ProposerPreferencesCache(
        path.join(opts.commitmentDir, "proposer-preferences.json"),
        identity,
        logger
      );
      const recoveredPreferences = await preferencesCache.load(proposerPreferencesTracker, clock.getCurrentSlot());
      logger.info("Restored cached proposer preferences", {recovered: recoveredPreferences});
      journal = await AsyncCommitmentJournal.start({directory: opts.commitmentDir, identity});
      startupJournals.push(journal);
      logger.info("Recovered builder commitments", {recovered});
    }
    const signal = opts.abortController.signal;

    const revealer = new Revealer(
      {
        config,
        logger,
        clock,
        ledger,
        bidSelector: new BidSelector({config, ledger, builderIndex: index}),
        payloadStore,
        envelopePublisher: new EnvelopePublisher({
          api,
          signer: builderSigner,
          ledger,
          builderIndex: index,
          retainReveal: journal ? (record) => journal.retainReveal(record) : undefined,
        }),
        builderIndex: index,
        metrics: opts.metrics,
        signal,
      },
      {...opts.reveal, cutoffBps: opts.reveal.cutoffBps ?? config.PAYLOAD_ATTESTATION_DUE_BPS}
    );

    const builderApiModules = {
      config,
      updateCutoffBps:
        opts.payloadSource.supportsUpdates && (opts.bidding.updateIntervalMs ?? 0) > 0
          ? (opts.bidding.updateCutoffBps ?? 1000)
          : undefined,
      logger,
      clock,
      api,
      bidStore,
      proposerDutiesTracker: new ProposerDutiesTracker(api, clock),
      builderIndex: index,
      metrics: opts.metrics,
      signal,
    };
    const builderApi = opts.builderApi ? getBuilderApi(builderApiModules, opts.builderApi) : null;
    const builderBidStreamApi = opts.builderApi ? getBuilderBidStreamApi(builderApiModules, opts.builderApi) : null;

    const gossipIdentities: GossipIdentity[] = [];
    try {
      for (const entry of additional) {
        const signer = new BuilderSigner(config, entry.keypair, assertCanSign);
        const assumedGossip =
          forkRegistry?.identities.get(signer.getPubkeyHex()) ??
          (clock.getCurrentEpoch() < config.GLOAS_FORK_EPOCH ? entry.assumedIdentity : undefined);
        const identity = assumedGossip
          ? await resolveBuilderIdentity(api, logger, signer.getPubkeyHex(), signal, clock, config, assumedGossip)
          : await resolveGossipBuilderIdentity(api, signer.getPubkeyHex(), signal);
        if ([index, ...gossipIdentities.map(({stage}) => stage.builderIndex)].includes(identity.index))
          throw Error("GOSSIP_STAGE_DUPLICATE_IDENTITY");
        const statusTracker = new BuilderStatusTracker(
          api,
          logger,
          identity.index,
          null,
          assumedGossip ? {status: identity.status, balance: identity.builder.balance} : undefined,
          assumedGossip !== undefined ? signer.getPubkeyHex() : undefined
        );
        const extraLedger = new BidLedger();
        const extraBidStore = new BidStore();
        if (!opts.commitmentDir) throw Error("GOSSIP_STAGES_REQUIRE_COMMITMENT_DIRECTORY");
        const directory = path.join(gossipJournalDirectory(opts.commitmentDir), signer.getPubkeyHex());
        const journalIdentity = {
          genesisValidatorsRoot: toRootHex(genesis.genesisValidatorsRoot),
          pubkey: signer.getPubkeyHex(),
        };
        const recovered = new CommitmentJournal(directory, journalIdentity, clock.getCurrentSlot()).recover(
          clock.getCurrentSlot(),
          payloadStore,
          extraBidStore,
          extraLedger
        );
        const extraJournal = await AsyncCommitmentJournal.start({
          directory,
          identity: journalIdentity,
          sharedPayloadDirectory: opts.commitmentDir,
        });
        startupJournals.push(extraJournal);
        const stage: GossipStage = {
          deadlineBps: entry.deadlineBps,
          builderIndex: identity.index,
          ledger: extraLedger,
          bidStore: extraBidStore,
          getBuilderStatus: () => statusTracker.getBiddingStatus(),
          bidPublisher: new BidPublisher({
            api,
            config,
            signer,
            ledger: extraLedger,
            builderIndex: identity.index,
            hasPayload: ({blockHash}) => payloadStore.has(blockHash),
            requireOfferContext: true,
            canSign: ({blockHash}, offered) =>
              isOrderOfferAllowed((offered ?? payloadStore.get(blockHash))?.payload.orderMetadata),
            retainCommitment: async (bid, offered) => {
              const stored = offered;
              if (!stored) throw Error("COMMITMENT_OFFER_MISSING");
              const started = performance.now();
              const reference = journal?.getReference(stored);
              const retentionMode = await extraJournal.retainShared(bid, stored, reference);
              logger.debug("Persisted staged builder commitment", {
                retentionMode,
                slot: bid.message.slot,
                builderIndex: identity.index,
                elapsedMs: performance.now() - started,
              });
            },
          }),
        };
        const extraRevealer = new Revealer(
          {
            config,
            logger,
            clock,
            ledger: extraLedger,
            payloadStore,
            bidSelector: new BidSelector({config, ledger: extraLedger, builderIndex: identity.index}),
            envelopePublisher: new EnvelopePublisher({
              api,
              signer,
              ledger: extraLedger,
              builderIndex: identity.index,
              retainReveal: (record) => extraJournal.retainReveal(record),
            }),
            builderIndex: identity.index,
            metrics: opts.metrics,
            signal,
          },
          {...opts.reveal, cutoffBps: opts.reveal.cutoffBps ?? config.PAYLOAD_ATTESTATION_DUE_BPS}
        );
        gossipIdentities.push({
          stage,
          builderStatusTracker: statusTracker,
          revealer: extraRevealer,
          journal: extraJournal,
        });
        logger.info("Initialized staged gossip identity", {
          builderIndex: identity.index,
          deadlineBps: entry.deadlineBps,
          recovered,
        });
      }
      const bidder = new Bidder(
        {
          gossipStages: gossipIdentities.map(({stage}) => stage),
          config,
          logger,
          clock,
          api,
          orchestrator: new PayloadOrchestrator(
            opts.payloadSource,
            {getPayloadTimeout: opts.bidding.getPayloadTimeout},
            signal
          ),
          payloadStore,
          ledger,
          policy: new ProportionalBidPolicy(opts.bidding),
          bidPublisher: new BidPublisher({
            api,
            config,
            signer: builderSigner,
            ledger,
            builderIndex: index,
            hasPayload: ({blockHash}) => payloadStore.has(blockHash),
            requireOfferContext: true,
            canSign: ({blockHash}, offered) =>
              isOrderOfferAllowed((offered ?? payloadStore.get(blockHash))?.payload.orderMetadata),
            retainCommitment: journal
              ? async (bid, offered) => {
                  if (config.getForkName(bid.message.slot) !== ForkName.gloas)
                    throw Error("COMMITMENT_UNSUPPORTED_FORK");
                  const stored = offered;
                  if (!stored) throw Error("COMMITMENT_OFFER_MISSING");
                  const started = performance.now();
                  const timing = await journal.retainMeasured(bid, stored);
                  logger.debug("Persisted builder commitment", {
                    slot: bid.message.slot,
                    blockHash: stored.blockHash,
                    ...timing,
                    elapsedMs: performance.now() - started,
                  });
                }
              : undefined,
          }),
          bidStore,
          proposerPreferencesTracker,
          headTracker,
          proposerDutiesTracker: builderApiModules.proposerDutiesTracker,
          canRetainAlternate: () => journal?.canRetainAlternate() === true,
          builderPubkey: fromHex(builderSigner.getPubkeyHex()),
          getBuilderStatus: () => builderStatusTracker.getBiddingStatus(),
          builderIndex: index,
          executionFeeRecipient: opts.executionFeeRecipient,
          metrics: opts.metrics,
          signal,
        },
        opts.bidding
      );

      if (clock.getCurrentEpoch() >= config.GLOAS_FORK_EPOCH) {
        await Builder.refreshBalances(clock.getCurrentEpoch(), builderStatusTracker, ledger, gossipIdentities);
      }
      return new Builder({
        forkRegistry,
        preferencesCache,
        gossipIdentities,
        opts,
        builderSigner,
        blockObserver,
        builderStatusTracker,
        proposerPreferencesTracker,
        headTracker,
        proposerPreferencesRecovery,
        clock,
        index,
        payloadStore,
        bidStore,
        ledger,
        bidder,
        revealer,
        builderApi,
        builderBidStreamApi,
        journal,
        signingGuard,
      });
    } catch (error) {
      await Promise.allSettled(startupJournals.map((item) => item.close()));
      throw error;
    }
  }

  /** Only release a journal's liabilities when this identity has a matching on-chain balance
   * and payment snapshot. A failed poll for one identity must not disable the others. */
  private static async refreshBalances(
    epoch: Epoch,
    primary: BuilderStatusTracker,
    ledger: BidLedger,
    identities: GossipIdentity[]
  ): Promise<boolean> {
    const snapshot = await primary.fetchPaymentSnapshot();
    if (!snapshot) return false;
    const accounts = [
      {tracker: primary, ledger},
      ...identities.map(({builderStatusTracker, stage}) => ({tracker: builderStatusTracker, ledger: stage.ledger})),
    ];
    const results = await Promise.all(
      accounts.map(async ({tracker, ledger}) => {
        const polled = await tracker.poll(epoch, snapshot);
        // Keep local holds for reorgs inside the reveal window. A recent win may count twice
        // until the next poll, which is safer than releasing it on a short-lived branch.
        if (polled) ledger.settlePaymentsBefore(snapshot.slot - PAYLOAD_RETENTION_SLOTS);
        return polled || tracker.disabled;
      })
    );
    return results.every(Boolean);
  }

  private async pollBuilderStatus(epoch: Epoch): Promise<void> {
    if (epoch * SLOTS_PER_EPOCH < this.firstBuildSlot) return;
    this.statusPoll ??= this.updateBuilderStatus(epoch).finally(() => {
      this.statusPoll = undefined;
    });
    await this.statusPoll;
  }

  private async updateBuilderStatus(epoch: Epoch): Promise<void> {
    try {
      this.builderStatusStale = !(await Builder.refreshBalances(
        epoch,
        this.builderStatusTracker,
        this.ledger,
        this.gossipIdentities
      ));
      // After a complete live poll, all identities are bound to the active
      // registry, including for any late events on older parents.
      if (!this.builderStatusStale) this.forkRegistry = undefined;
    } catch (error) {
      this.builderStatusStale = true;
      if (!isErrorAborted(error)) this.logger.error("Failed to refresh builder balances", {epoch}, error as Error);
    }
  }

  private async refreshPreferences(slot: Slot): Promise<void> {
    try {
      await this.proposerPreferencesRecovery.refresh(slot);
      await this.bidder.onProposerPreferences();
    } catch (error) {
      if (!isErrorAborted(error)) this.logger.error("Failed to refresh proposer preferences", {slot}, error as Error);
    }
  }

  private async onSlot(slot: number): Promise<void> {
    this.payloadStore.prune(slot);
    this.bidStore.prune(slot);
    this.proposerPreferencesTracker.prune(slot);
    this.headTracker.prune(slot);
    if (this.builderStatusStale && slot % SLOTS_PER_EPOCH !== 0) {
      void this.pollBuilderStatus(Math.floor(slot / SLOTS_PER_EPOCH));
    }
    this.ledger.prune(slot);
    void this.refreshPreferences(slot);
    for (const identity of this.gossipIdentities) {
      identity.stage.bidStore.prune(slot);
      identity.stage.ledger.prune(slot);
    }
    await Promise.all(
      this.gossipIdentities.map(async (identity) => {
        try {
          await identity.journal?.prune(slot);
        } catch (error) {
          this.logger.error(
            "Failed to prune builder commitments",
            {slot, builderIndex: identity.stage.builderIndex},
            error as Error
          );
        }
      })
    );
    try {
      await this.journal?.prune(slot);
    } catch (error) {
      this.logger.error("Failed to prune builder commitments", {slot}, error as Error);
    }
    void this.preferencesCache?.save(this.proposerPreferencesTracker, this.clock.getCurrentSlot());
  }

  /** SSE does not replay a selection received while the process was offline. */
  private async recoverHead(api: ApiClient): Promise<void> {
    try {
      const response = await api.beacon.getBlockHeader({blockId: "head"}, {signal: this.controller.signal});
      const head = response.value();
      await this.blockObserver.processBlockEvent(
        {
          slot: head.header.message.slot,
          block: toRootHex(head.root),
          executionOptimistic: response.meta().executionOptimistic,
        },
        this.controller.signal
      );
    } catch (error) {
      if (!isErrorAborted(error)) this.logger.warn("Unable to recover current head selection", {}, error as Error);
    }
  }

  private subscribeToEvents(api: ApiClient): void {
    const signal = this.controller.signal;
    if (signal.aborted) return;

    const topics = [
      routes.events.EventType.headV2,
      routes.events.EventType.block,
      routes.events.EventType.proposerPreferences,
      routes.events.EventType.payloadAttributes,
    ];
    this.logger.verbose("Subscribing to builder events", {topics: topics.join(",")});
    api.events
      .eventstream({
        topics,
        signal,
        onEvent: (event) => {
          void this.onEvent(event);
        },
        onOpen: () => {
          this.headSlotsWithoutPayloadAttributes = 0;
          void this.refreshPreferences(this.clock.getCurrentSlot());
        },
        onError: (error) => {
          if (!signal.aborted) this.logger.error("Failed to receive builder event", {topics: topics.join(",")}, error);
        },
        onClose: () => {
          if (signal.aborted) {
            this.logger.verbose("Closed builder event stream", {topics: topics.join(",")});
          } else {
            this.logger.error("Builder event stream closed unexpectedly", {topics: topics.join(",")});
          }
        },
      })
      .catch((error: unknown) => {
        if (!signal.aborted && !isErrorAborted(error)) {
          this.logger.error(
            "Failed to subscribe to builder events",
            {topics: topics.join(",")},
            error instanceof Error ? error : Error(String(error))
          );
        }
      });
  }

  private isRelevantBlock(event: routes.events.EventData[routes.events.EventType.block]): boolean {
    if (!("builderIndex" in event)) return true;
    if (
      event.builderIndex === this.index ||
      this.gossipIdentities.some(({stage}) => stage.builderIndex === event.builderIndex) ||
      this.ledger.getBidsForSlot(event.slot).length > 0 ||
      this.gossipIdentities.some(({stage}) => stage.ledger.getBidsForSlot(event.slot).length > 0)
    )
      return true;
    this.logger.debug("Ignoring block of another builder in slot without own bid", {
      slot: event.slot,
      blockRoot: event.block,
      builderIndex: event.builderIndex,
    });
    return false;
  }

  private async onEvent(event: routes.events.BeaconEvent): Promise<void> {
    const signal = this.controller.signal;
    if (signal.aborted) return;

    try {
      switch (event.type) {
        case routes.events.EventType.headV2:
          this.headTracker.onHead(event.message.data);
          this.checkPayloadAttributesEmitted(event.message.data.slot);
          break;
        case routes.events.EventType.block:
          if (this.isRelevantBlock(event.message)) {
            await this.blockObserver.processBlockEvent(event.message, signal);
          }
          break;
        case routes.events.EventType.proposerPreferences:
          if (this.proposerPreferencesTracker.onProposerPreferences(event.message.data)) {
            await this.bidder.onProposerPreferences(event.message.data.message.proposalSlot);
          }
          break;
        case routes.events.EventType.payloadAttributes:
          this.headSlotsWithoutPayloadAttributes = 0;
          this.missingPayloadAttributesWarned = false;
          if (this.forkRegistry) {
            if (event.message.data.proposalSlot < this.firstBuildSlot) return;
            // The first real Gloas state can arrive after the epoch poll.
            // Refresh immediately rather than missing the next proposal.
            if (event.message.data.proposalSlot > this.firstBuildSlot) {
              const epoch = Math.floor(this.clock.getCurrentSlot() / SLOTS_PER_EPOCH);
              const joined = this.statusPoll !== undefined;
              await this.pollBuilderStatus(epoch);
              // The epoch poll might still have read a pre-upgrade head.
              if (joined && this.forkRegistry) await this.pollBuilderStatus(epoch);
            }
            const {proposalSlot, parentBlockRoot} = event.message.data;
            await this.forkRegistry?.verify(
              toRootHex(parentBlockRoot),
              () => this.clock.getCurrentSlot() <= proposalSlot
            );
            if (signal.aborted || this.clock.getCurrentSlot() > proposalSlot) return;
          }
          await this.bidder.onPayloadAttributes(event.message);
          break;
      }
    } catch (error) {
      if (!signal.aborted && !isErrorAborted(error)) {
        this.logger.warn(
          "Failed to process builder event",
          {eventType: event.type},
          error instanceof Error ? error : Error(String(error))
        );
      }
    }
  }

  /**
   * Counts the slots with a timely head announced since the last payload attributes. A beacon node emitting them
   * for every slot keeps the count at 0 or 1, the attributes for the next slot follow each head. Head events prove
   * the event stream is delivering, the builder is not just starting up or disconnected.
   */
  private checkPayloadAttributesEmitted(headSlot: Slot): void {
    // Assumed identities may start weeks before Gloas, when no build events are due.
    if (headSlot + 1 < this.firstBuildSlot) return;
    // A beacon node that is catching up announces heads of past slots in a burst, payload attributes are only
    // emitted once per slot and for the current slot
    if (headSlot < this.clock.getCurrentSlot()) return;
    // The head of a slot can be announced more than once, e.g. when its payload becomes available
    if (this.latestHeadSlot !== null && headSlot <= this.latestHeadSlot) return;
    this.latestHeadSlot = headSlot;

    // The count starts again when the event stream reconnects, only warn once until payload attributes are received
    if (
      ++this.headSlotsWithoutPayloadAttributes >= MISSING_PAYLOAD_ATTRIBUTES_WARN_SLOTS &&
      !this.missingPayloadAttributesWarned
    ) {
      this.missingPayloadAttributesWarned = true;
      this.logger.warn("Not receiving payload attributes from the beacon node, ensure it runs with proper settings", {
        headSlot,
        slotsWithoutPayloadAttributes: this.headSlotsWithoutPayloadAttributes,
      });
    }
  }

  async close(): Promise<void> {
    this.signingGuard?.revoke();
    this.controller.abort();
    await Promise.all([
      this.preferencesCache?.close(this.proposerPreferencesTracker, this.clock.getCurrentSlot()),
      this.journal?.close(),
      ...this.gossipIdentities.map((identity) => identity.journal?.close()),
    ]);
    await this.signingGuard?.close();
  }
}
