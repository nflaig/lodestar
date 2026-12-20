import {MIN_DEPOSIT_AMOUNT} from "@lodestar/params";
import {MAX_BID_REVISIONS_PER_SLOT} from "./services/commitmentLimits.js";

export const defaultOptions = {
  // Source beacon node the builder connects to
  beaconNodeUrl: "http://127.0.0.1:9596",
  requestTimeout: 10_000,

  execution: {
    /**
     * Delay in milliseconds between retries of an engine API request. The default of the beacon node exceeds the
     * time the builder has to prepare and retrieve a payload, a request would be aborted before it is retried
     * and the reason it failed, e.g. an execution client that can not be reached, would not be reported
     */
    retryDelay: 100,
  },

  proposerPreferences: {
    /** Deadline for polling proposer preferences from a beacon node, keeps slot ticks short */
    timeoutMs: 1000,
  },

  bidding: {
    /** Share of the payload value offered to the proposer */
    shareBps: 10_000,
    fixedCostGwei: 0,
    subsidyGwei: 0,
    minValueGwei: 0,
    /** Retrieve the payload and publish the bid at 95% of the slot before the proposal slot */
    deadlineBps: 9500,
    getPayloadTimeout: 1000,
    updateIntervalMs: 0,
    fastSlotPolling: false,
    updateCutoffBps: 1000,
    maxRevisionsPerSlot: MAX_BID_REVISIONS_PER_SLOT,
    alternateBranches: false,
    alternateGossip: false,
    primaryHandoff: false,
    alternateBuildDurationMs: 500,
    alternateRefreshBeforeSlotMs: 0,
    deferUnusedGossipStages: false,
    /** Do not bid when the builder balance falls below this. Each bid is limited to excess balance. */
    minOperatingBalanceGwei: MIN_DEPOSIT_AMOUNT,
  },

  reveal: {
    /** Past the payload attestation deadline, the PTC votes the payload as not present */
    adversarialDelayExecutionPayloadBps: 8000,
  },
};
