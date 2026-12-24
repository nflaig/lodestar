import {Worker} from "node:worker_threads";
import type {gloas} from "@lodestar/types";
import {ssz} from "@lodestar/types";
import {defer} from "@lodestar/utils";
import type {DurablePayload, JournalIdentity, RevealRecord} from "./commitmentJournal.js";
import {CommitmentJournalError} from "./commitmentJournalError.js";
import type {JournalCoverageFailure, JournalExposure} from "./orderExposure.js";
import {parseOrderMetadata, sameOrderMetadata} from "./orderMetadata.js";
import type {BuiltPayload, StoredPayload} from "./payloadStore.js";

export type JournalOperation =
  | {kind: "retain"; bid: gloas.SignedExecutionPayloadBid; stored: StoredPayload}
  | {kind: "retainReference"; bid: gloas.SignedExecutionPayloadBid; reference: DurablePayload}
  | {kind: "reveal"; record: RevealRecord}
  | {kind: "prune"; slot: number}
  | {kind: "exposure"; orderId: string; admittedAtUnixMs: number};
type JournalStoredPayload = Omit<StoredPayload, "payload"> & {
  payload: Omit<BuiltPayload, "executionPayload" | "blobsBundle"> & {
    blobsBundle: Omit<BuiltPayload["blobsBundle"], "proofs"> & {proofs: Uint8Array};
    executionPayload: Omit<BuiltPayload["executionPayload"], "transactions"> & {transactions: Uint8Array};
  };
};
export type JournalRequest = {
  id: number;
  operation:
    | Exclude<JournalOperation, {kind: "retain"}>
    | {kind: "retain"; bid: gloas.SignedExecutionPayloadBid; stored: JournalStoredPayload};
};
/** Restore both canonical lists after structured clone. Worker and
 * deterministic in-process journal tests use the same decoder. */
export function restoreJournalPayload(stored: JournalStoredPayload): StoredPayload {
  const {payload} = stored;
  return {
    ...stored,
    payload: {
      ...payload,
      blobsBundle: {
        ...payload.blobsBundle,
        proofs: ssz.gloas.BlobsBundle.fields.proofs.deserialize(payload.blobsBundle.proofs),
      },
      executionPayload: {
        ...payload.executionPayload,
        transactions: ssz.gloas.ExecutionPayload.fields.transactions.deserialize(payload.executionPayload.transactions),
      },
    },
  };
}
export type JournalReply = {
  id: number;
  error?: string;
  reference?: DurablePayload;
  exposure?: JournalExposure;
  coverageLost?: boolean;
  coverageFailure?: JournalCoverageFailure;
  prunedThroughUnixMs?: number;
  prunedOrderFilterFillBps?: number;
  workerMs?: number;
  syncMs?: number;
};
export type JournalWorkerData = {directory: string; identity: JournalIdentity; sharedPayloadDirectory?: string};
export type JournalThread = {
  on(event: "message", listener: (reply: JournalReply) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  postMessage(request: JournalRequest): void;
  terminate(): Promise<number>;
};

const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_OFFERS = 8;
const MAX_PENDING_OPERATIONS = 16;
const OPERATION_TIMEOUT = 10_000;
const STARTUP_TIMEOUT = 30_000;

type RetentionTiming = {queueMs?: number; dispatchMs?: number; workerMs?: number; syncMs?: number};
type Pending = {
  id: number;
  operation: JournalOperation;
  bytes: number;
  result: ReturnType<typeof defer<JournalExposure | undefined>>;
  timedOut?: boolean;
  measurement?: {enqueued: number; timing: RetentionTiming};
};

/** One worker owns journal mutation. Only one request is cloned into it at a
 * time; queued payloads borrow the publisher's immutable retained snapshots.
 * Reveal records have reserved queue capacity and run before queued offers. */
export class AsyncCommitmentJournal {
  readonly ready = defer<void>();
  private readonly queue: Pending[] = [];
  private active?: Pending;
  private pendingBytes = 0;
  private pendingOffers = 0;
  private nextId = 1;
  private failure?: Error;
  private coverageFailure?: JournalCoverageFailure;
  private prunedThrough = 0;
  private filterFillBps = 0;
  private readonly sharedRetentions = new Set<Promise<void>>();
  private closing = false;
  private initialized = false;
  private readonly references = new WeakMap<BuiltPayload["executionPayload"], DurablePayload>();
  private readonly closed = defer<void>();
  private timer: ReturnType<typeof setTimeout>;

  constructor(private readonly worker: JournalThread) {
    this.timer = setTimeout(() => this.fail(Error("COMMITMENT_WORKER_STARTUP_TIMEOUT")), STARTUP_TIMEOUT);
    worker.on("message", (reply: JournalReply) => this.onReply(reply));
    worker.on("error", (error: Error) => this.fail(error));
    worker.on("exit", () => {
      if (!this.closing || this.active || this.queue.length) this.fail(Error("COMMITMENT_WORKER_EXIT"));
      this.closed.resolve();
    });
  }

  static async start(data: JournalWorkerData): Promise<AsyncCommitmentJournal> {
    const journal = new AsyncCommitmentJournal(
      new Worker(new URL("./commitmentJournalWorker.js", import.meta.url), {workerData: data})
    );
    try {
      await journal.ready.promise;
      return journal;
    } catch (error) {
      await journal.close();
      throw error;
    }
  }

  retain(bid: gloas.SignedExecutionPayloadBid, stored: StoredPayload): Promise<void> {
    return this.enqueueRetention(bid, stored);
  }

  /** Durations belong to one offer. Worker time includes sync, and may
   * overlap the end of dispatch on the publishing thread. */
  async retainMeasured(bid: gloas.SignedExecutionPayloadBid, stored: StoredPayload): Promise<RetentionTiming> {
    const timing: RetentionTiming = {};
    await this.enqueueRetention(bid, stored, timing);
    return timing;
  }

  private enqueueRetention(
    bid: gloas.SignedExecutionPayloadBid,
    stored: StoredPayload,
    timing?: RetentionTiming
  ): Promise<void> {
    // Fixed-size SSZ vectors must be checked before packing. A short proof
    // must never be padded into a valid-looking record by serialization.
    for (const proof of stored.payload.blobsBundle.proofs) {
      if (proof?.length !== ssz.deneb.KZGProof.fixedSize)
        return Promise.reject(new CommitmentJournalError("COMMITMENT_BLOB_SHAPE", false));
    }
    const bytes =
      ssz.gloas.ExecutionPayload.value_serializedSize(stored.payload.executionPayload) +
      ssz.gloas.ExecutionRequests.value_serializedSize(stored.payload.executionRequests) +
      ssz.gloas.BlobsBundle.value_serializedSize(stored.payload.blobsBundle) +
      4096;
    return this.enqueue({kind: "retain", bid, stored}, bytes, timing) as Promise<void>;
  }

  canRetainAlternate(): boolean {
    return this.initialized && !this.failure && !this.closing && !this.active && this.queue.length === 0;
  }

  retainReveal(record: RevealRecord): Promise<void> {
    return this.enqueue({kind: "reveal", record}, 1024) as Promise<void>;
  }

  getReference(stored: StoredPayload): DurablePayload | undefined {
    const reference = this.references.get(stored.payload.executionPayload);
    if (!reference) return undefined;
    const orderMetadata = parseOrderMetadata(stored.payload.orderMetadata);
    return sameOrderMetadata(reference.orderMetadata, orderMetadata) ? reference : {...reference, orderMetadata};
  }

  retainReference(bid: gloas.SignedExecutionPayloadBid, reference: DurablePayload): Promise<void> {
    return this.enqueue(
      {kind: "retainReference", bid, reference},
      4096 + reference.files.length * 512
    ) as Promise<void>;
  }

  async retainShared(
    bid: gloas.SignedExecutionPayloadBid,
    stored: StoredPayload,
    reference: DurablePayload | undefined
  ): Promise<"reference" | "snapshot"> {
    const completed = defer<void>();
    this.sharedRetentions.add(completed.promise);
    try {
      if (reference) {
        try {
          await this.retainReference(bid, reference);
          return "reference";
        } catch (error) {
          if (!(error instanceof CommitmentJournalError) || error.message !== "COMMITMENT_REFERENCE_UNAVAILABLE")
            throw error;
        }
      }
      await this.retain(bid, stored);
      return "snapshot";
    } finally {
      this.sharedRetentions.delete(completed.promise);
      completed.resolve();
    }
  }

  prune(slot: number): Promise<void> {
    for (const pending of this.queue) {
      if (pending.operation.kind === "prune") {
        pending.operation.slot = Math.max(pending.operation.slot, slot);
        return pending.result.promise as Promise<void>;
      }
    }
    return this.enqueue({kind: "prune", slot}, 0) as Promise<void>;
  }

  get prunedOrderFilterFillBps(): number {
    return this.filterFillBps;
  }

  get prunedThroughUnixMs(): number {
    return this.prunedThrough;
  }

  get exposureFailureReason(): JournalCoverageFailure | undefined {
    return this.coverageFailure;
  }

  isHealthy(): boolean {
    return this.initialized && !this.failure && !this.closing && !this.coverageFailure;
  }

  async queryExposure(orderId: string, admittedAtUnixMs: number): Promise<JournalExposure> {
    // Reference fallback is enqueued after its reply; a queue-only barrier could overtake it.
    if (this.sharedRetentions.size > 0) await Promise.all(this.sharedRetentions);
    const result = await this.enqueue({kind: "exposure", orderId, admittedAtUnixMs}, 0);
    if (!result) throw Error("COMMITMENT_EXPOSURE_RESPONSE");
    return result;
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      if (this.active?.timedOut) this.fail(Error("COMMITMENT_WORKER_CLOSE_TIMEOUT"));
      else if (!this.active && !this.queue.length) await this.stop();
    }
    await this.closed.promise;
  }

  private enqueue(
    operation: JournalOperation,
    bytes: number,
    timing?: RetentionTiming
  ): Promise<JournalExposure | undefined> {
    if (this.failure) return Promise.reject(new CommitmentJournalError(this.failure.message, false));
    if (this.closing) return Promise.reject(new CommitmentJournalError("COMMITMENT_WORKER_CLOSED", false));
    const exposurePending =
      Number(this.active?.operation.kind === "exposure") +
      this.queue.filter((pending) => pending.operation.kind === "exposure").length;
    if (operation.kind === "exposure" && exposurePending > 0)
      return Promise.reject(new CommitmentJournalError("COMMITMENT_EXPOSURE_BUSY", false));
    if (
      this.queue.length + Number(this.active !== undefined) - exposurePending >= MAX_PENDING_OPERATIONS ||
      ((operation.kind === "retain" || operation.kind === "retainReference") &&
        (this.pendingOffers >= MAX_PENDING_OFFERS || this.pendingBytes + bytes > MAX_PENDING_BYTES))
    )
      return Promise.reject(new CommitmentJournalError("COMMITMENT_WORKER_CAPACITY", false));
    const pending: Pending = {id: this.nextId++, operation, bytes, result: defer<JournalExposure | undefined>()};
    if (timing) pending.measurement = {enqueued: performance.now(), timing};
    this.pendingBytes += bytes;
    if (operation.kind === "retain" || operation.kind === "retainReference") this.pendingOffers++;
    if (operation.kind === "reveal") this.queue.unshift(pending);
    else this.queue.push(pending);
    this.pump();
    return pending.result.promise;
  }

  private pump(): void {
    if (this.active || this.failure || !this.initialized) return;
    this.active = this.queue.shift();
    if (!this.active) {
      if (this.closing) void this.stop();
      return;
    }
    const {id, operation, measurement} = this.active;
    const dispatch = measurement ? performance.now() : 0;
    if (measurement) measurement.timing.queueMs = dispatch - measurement.enqueued;
    this.timer = setTimeout(() => {
      if (this.closing) this.fail(Error("COMMITMENT_WORKER_CLOSE_TIMEOUT"));
      else if (this.active) {
        // The caller stops waiting, but a slow disk can still complete. Keep
        // ownership until the late reply so pending reveals can then proceed.
        this.active.timedOut = true;
        this.coverageFailure ??= "worker_timeout";
        this.active.result.reject(new CommitmentJournalError("COMMITMENT_WORKER_TIMEOUT", true));
      }
    }, OPERATION_TIMEOUT);
    try {
      // Structured clone drops SerializedList's iterator and length getter.
      // Send its canonical SSZ bytes; the worker validates and restores it.
      let message: JournalRequest["operation"];
      if (operation.kind === "retain") {
        const transactionBytes = operation.stored.payload.executionPayload.transactions.bytes;
        const bundle = operation.stored.payload.blobsBundle;
        message = {
          ...operation,
          stored: {
            ...operation.stored,
            payload: {
              ...operation.stored.payload,
              // One SSZ list replaces 128 structured-clone objects per blob.
              // Keep the original retained views untouched for reveal.
              blobsBundle: {...bundle, proofs: ssz.gloas.BlobsBundle.fields.proofs.serialize(bundle.proofs)},
              executionPayload: {
                ...operation.stored.payload.executionPayload,
                transactions:
                  transactionBytes.byteLength === transactionBytes.buffer.byteLength
                    ? transactionBytes
                    : new Uint8Array(transactionBytes),
              },
            },
          },
        };
      } else message = operation;
      // Clone, never transfer: old snapshots must remain available for reveal.
      this.worker.postMessage({id, operation: message} satisfies JournalRequest);
      if (measurement) measurement.timing.dispatchMs = performance.now() - dispatch;
    } catch (error) {
      this.fail(error instanceof Error ? error : Error(String(error)));
    }
  }

  private onReply(reply: JournalReply): void {
    clearTimeout(this.timer);
    // A worker without diagnostics can still report lost coverage.
    this.coverageFailure ??= reply.coverageFailure ?? (reply.coverageLost ? "worker_unavailable" : undefined);
    if (reply.prunedThroughUnixMs !== undefined) this.prunedThrough = reply.prunedThroughUnixMs;
    if (reply.prunedOrderFilterFillBps !== undefined) this.filterFillBps = reply.prunedOrderFilterFillBps;
    if (reply.id === 0) {
      if (this.initialized) this.fail(Error("COMMITMENT_WORKER_RESPONSE"));
      else if (reply.error) this.fail(Error(reply.error));
      else {
        this.initialized = true;
        this.ready.resolve();
        this.pump();
      }
      return;
    }
    const pending = this.active;
    if (!pending || reply.id !== pending.id) {
      this.fail(Error("COMMITMENT_WORKER_RESPONSE"));
      return;
    }
    this.active = undefined;
    if (pending.measurement) {
      pending.measurement.timing.workerMs = reply.workerMs;
      pending.measurement.timing.syncMs = reply.syncMs;
    }
    this.pendingBytes -= pending.bytes;
    if (pending.operation.kind === "retain" || pending.operation.kind === "retainReference") this.pendingOffers--;
    if (reply.error) {
      // This refusal is checked before any journal write/link, including after
      // recovery. It cannot make an earlier exposure uncertain.
      const admissionRefused = reply.error === "COMMITMENT_SLOT_ADMISSION_LIMIT";
      if (!admissionRefused && reply.error !== "COMMITMENT_REFERENCE_UNAVAILABLE")
        this.coverageFailure ??= "worker_error";
      pending.result.reject(new CommitmentJournalError(reply.error, !admissionRefused));
    } else {
      if (pending.operation.kind === "retain" && reply.reference)
        this.references.set(pending.operation.stored.payload.executionPayload, reply.reference);
      pending.result.resolve(reply.exposure);
    }
    this.pump();
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    clearTimeout(this.timer);
    this.ready.reject(error);
    this.active?.result.reject(new CommitmentJournalError(error.message, true));
    this.active = undefined;
    for (const pending of this.queue.splice(0)) pending.result.reject(new CommitmentJournalError(error.message, false));
    this.pendingBytes = this.pendingOffers = 0;
    void this.stop();
  }

  private async stop(): Promise<void> {
    clearTimeout(this.timer);
    await this.worker.terminate();
    this.closed.resolve();
  }
}
