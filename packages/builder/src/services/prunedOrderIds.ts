// A 32-byte order ID is already a Keccak digest. Use independent words of that
// digest for eight disjoint 1 MiB partitions, without hashing again at prune time.
const PARTITIONS = 8;
const PARTITION_BITS = 1 << 23;
const TOTAL_BITS = PARTITIONS * PARTITION_BITS;

/**
 * Append-only Bloom filter for one journal's lifetime. Never rotate or delete
 * bits. A repeated order ID can have a new admission time. A false positive
 * only prevents an absence claim for that ID, it never creates a commitment.
 * Retained commitments are always looked up separately and exactly.
 */
export class PrunedOrderIds {
  private bits?: Uint8Array;
  private used = 0;

  get fillBps(): number {
    return Math.floor((this.used * 10_000) / TOTAL_BITS);
  }

  /** Order metadata and exposure requests use canonical 32-byte hex IDs. */
  add(orderId: string): void {
    this.bits ??= new Uint8Array(TOTAL_BITS / 8);
    const bits = this.bits;
    const hash = Buffer.from(orderId.slice(2), "hex");
    for (let i = 0; i < PARTITIONS; i++) {
      const bit = position(hash, i);
      const byte = bit >>> 3;
      const mask = 1 << (bit & 7);
      if ((bits[byte] & mask) === 0) {
        bits[byte] |= mask;
        this.used++;
      }
    }
  }

  mightContain(orderId: string): boolean {
    if (!this.bits) return false;
    const hash = Buffer.from(orderId.slice(2), "hex");
    for (let i = 0; i < PARTITIONS; i++) {
      const bit = position(hash, i);
      if ((this.bits[bit >>> 3] & (1 << (bit & 7))) === 0) return false;
    }
    return true;
  }
}

function position(hash: Buffer, partition: number): number {
  return partition * PARTITION_BITS + (hash.readUInt32BE(partition * 4) & (PARTITION_BITS - 1));
}
