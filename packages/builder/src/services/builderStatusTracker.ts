import {ApiClient, routes} from "@lodestar/api";
import {BuilderIndex, BuilderStatus, Epoch, RootHex, Slot} from "@lodestar/types";
import {Logger, isErrorAborted, prettyGweiToEth, toRootHex} from "@lodestar/utils";
import {getBuilderStatus} from "../identity.js";
import {Metrics, builderStatusValue} from "../metrics.js";

export type PaymentSnapshot = {
  slot: Slot;
  state: RootHex;
  pending: ReadonlyMap<BuilderIndex, number>;
};

/**
 * Service for tracking builder status.
 * Provides regular builder status and balance updates for operator diagnostics.
 */
export class BuilderStatusTracker {
  private readonly api: ApiClient;
  private readonly logger: Logger;
  private readonly index: BuilderIndex;
  private readonly metrics: Metrics | null;

  private readonly pollId: routes.beacon.BuilderId;
  private readonly assumed: boolean;

  private status?: BuilderStatus;
  private balanceGwei?: number;
  private pendingPaymentsGwei = 0;
  private lastBalanceSlot?: Slot;
  private verified = false;
  private mismatch = false;

  constructor(
    api: ApiClient,
    logger: Logger,
    index: BuilderIndex,
    metrics: Metrics | null,
    /** Status the builder was resolved with, the beacon node can't be polled for it before the first Gloas block */
    initial?: {status: BuilderStatus; balance: number},
    /** Pubkey of an assumed identity: polled instead of the index, so the registry can contradict the assumed index */
    assumedPubkey?: string
  ) {
    this.api = api;
    this.logger = logger;
    this.index = index;
    this.metrics = metrics;
    this.status = initial?.status;
    this.balanceGwei = initial?.balance;
    this.pollId = assumedPubkey ?? index;
    this.assumed = assumedPubkey !== undefined;
  }

  /** Share the state and the two payment lists across the signing identities. The header pins
   * all reads to one state, even if a new head arrives between the requests. */
  async fetchPaymentSnapshot(): Promise<PaymentSnapshot | null> {
    try {
      const {header} = (await this.api.beacon.getBlockHeader({blockId: "head"})).value();
      const stateId = toRootHex(header.message.stateRoot);
      const [payments, withdrawals] = await Promise.all([
        this.api.beacon.getBuilderPendingPayments({stateId}),
        this.api.beacon.getBuilderPendingWithdrawals({stateId}),
      ]);
      const pending = new Map<BuilderIndex, number>();
      for (const {builderIndex, amount} of [
        ...payments.value().map(({withdrawal}) => withdrawal),
        ...withdrawals.value(),
      ]) {
        const total = (pending.get(builderIndex) ?? 0) + amount;
        if (!Number.isSafeInteger(total) || total < 0) throw Error("Invalid builder payment total");
        pending.set(builderIndex, total);
      }
      return {slot: header.message.slot, state: stateId, pending};
    } catch (e) {
      if (!isErrorAborted(e)) this.logger.warn("Couldn't fetch the builder pending payments", {}, e as Error);
      return null;
    }
  }

  get disabled(): boolean {
    return this.mismatch;
  }

  async poll(currentEpoch: Epoch, snapshot: PaymentSnapshot): Promise<boolean> {
    if (this.mismatch) return false;
    // Never rewind a balance after the corresponding local reservations have been released.
    if (this.lastBalanceSlot !== undefined && snapshot.slot < this.lastBalanceSlot) {
      this.logger.warn("Ignoring older builder balance snapshot", {
        builderIndex: this.index,
        slot: snapshot.slot,
        lastSlot: this.lastBalanceSlot,
      });
      return false;
    }
    const builderStatus = await getBuilderStatus(this.api, this.logger, this.pollId, snapshot.state);
    if (builderStatus !== null && builderStatus.index !== this.index) {
      // Bids are signed with the assumed index, every one of them would be invalid: stop bidding and let the
      // operator restart without the assumption
      this.mismatch = true;
      this.status = undefined;
      this.balanceGwei = undefined;
      this.logger.error("Builder index differs from the assumed one, not bidding", {
        assumed: this.index,
        actual: builderStatus.index,
        epoch: currentEpoch,
      });
      return false;
    }
    if (builderStatus !== null && this.assumed && !this.verified) {
      this.verified = true;
      this.logger.info("Assumed builder identity confirmed by the beacon node", {
        index: this.index,
        epoch: currentEpoch,
      });
    }
    if (builderStatus !== null) {
      if (this.status !== undefined && this.status !== builderStatus.status) {
        this.logger.info("Builder status changed", {from: this.status, to: builderStatus.status, epoch: currentEpoch});
      }
      this.status = builderStatus.status;
      this.balanceGwei = builderStatus.balance;
      this.lastBalanceSlot = snapshot.slot;
      this.pendingPaymentsGwei = snapshot.pending.get(this.index) ?? 0;
      this.logger.info("Builder status", {
        builderIndex: this.index,
        status: builderStatus.status,
        balance: prettyGweiToEth(builderStatus.balance),
        pendingPayments: prettyGweiToEth(this.pendingPaymentsGwei),
        epoch: currentEpoch,
      });
      this.metrics?.builderStatus.set(builderStatusValue[builderStatus.status]);
      this.metrics?.builderBalance.set(builderStatus.balance);
      this.metrics?.builderPendingPayments.set(this.pendingPaymentsGwei);
      return true;
    }
    return false;
  }

  /** Spendable balance before reserving the minimum deposit and more recent local wins. */
  getBiddingStatus(): ReturnType<BuilderStatusTracker["getStatus"]> {
    const {status, balance} = this.getStatus();
    return {status, balance: balance === undefined ? undefined : Math.max(0, balance - this.pendingPaymentsGwei)};
  }

  getStatus(): {status: BuilderStatus | undefined; balance: number | undefined} {
    return {
      status: this.status,
      balance: this.balanceGwei,
    };
  }
}
