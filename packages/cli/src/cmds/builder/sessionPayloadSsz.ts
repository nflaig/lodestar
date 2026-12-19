import {ByteListType, ByteVectorType, ContainerType, ListCompositeType, type ValueOf} from "@chainsafe/ssz";
import {BuiltPayloadGloas, deserializeExecutionRequestsFromBytes} from "@lodestar/beacon-node";
import type {BuildRequest} from "@lodestar/builder";
import {ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";

// zbuilder's v1 envelope wraps the same payload as Lodestar's SSZ Engine API.
// An empty retained list is a primary read. A singleton grants a new alternate offer.
const Bytes16 = new ByteVectorType(16);
const Retained = new ContainerType({
  instance: Bytes16,
  serial: ssz.UintBn64,
  currentGeneration: ssz.UintBn64,
  parentHash: ssz.Bytes32,
  parentBeaconBlockRoot: ssz.Bytes32,
  blockHash: ssz.Bytes32,
  slot: ssz.UintBn64,
});

export const SessionPayloadEnvelope = new ContainerType({
  id: ssz.UintNum64,
  sessionId: new ByteListType(64),
  namespace: Bytes16,
  generation: ssz.UintBn64,
  leaseMs: ssz.Uint16,
  orderIds: new ListCompositeType(ssz.Bytes32, 256),
  doNotOfferBefore: ssz.UintNum64,
  retained: new ListCompositeType(Retained, 1),
  payload: BuiltPayloadGloas,
});

// A JSON object cannot bypass the engine parser by claiming to be pre-decoded.
// Parse execution requests inside the normal validation and retained-offer cleanup scope.
export class SessionSszPayload {
  constructor(private readonly value: ValueOf<typeof BuiltPayloadGloas>) {}

  parse() {
    const {payload, blockValue, executionRequests, blobsBundle, shouldOverrideBuilder} = this.value;
    if (shouldOverrideBuilder) throw new Error("Unexpected constructor override");
    return {
      executionPayload: payload,
      executionPayloadValue: blockValue,
      executionRequests: deserializeExecutionRequestsFromBytes(ForkName.gloas, executionRequests),
      blobsBundle,
    };
  }
}

function quantity(value: bigint): string {
  return "0x" + value.toString(16);
}

export function sessionSsz(sessionId: string, retained: boolean) {
  // A retained response can finish its socket write before the receiver detects
  // a session/RPC id mismatch. Keep only the binding needed for bounded cleanup.
  let pending: {id: string; slot: bigint; parent: string; beaconParent: string} | undefined;
  return {
    failedOffer(request: BuildRequest) {
      if (
        pending &&
        pending.slot === BigInt(request.payloadAttributes.slotNumber) &&
        pending.parent === request.forkchoiceState.headBlockHash.toLowerCase() &&
        pending.beaconParent === toHex(request.payloadAttributes.parentBeaconBlockRoot)
      )
        return pending.id;
      return undefined;
    },
    mediaType: "application/vnd.zbuilder.payload.v1+ssz",
    maxBytes: 32 << 20,
    decode(bytes: Uint8Array) {
      const value = SessionPayloadEnvelope.deserialize(bytes);
      const offer = value.retained[0];
      const offerId = offer ? `offer-${toHex(offer.instance).slice(2)}-${offer.serial}` : undefined;
      if (retained && offer && offerId && ssz.Bytes32.equals(offer.blockHash, value.payload.payload.blockHash)) {
        pending = {
          id: offerId,
          slot: offer.slot,
          parent: toHex(offer.parentHash),
          beaconParent: toHex(offer.parentBeaconBlockRoot),
        };
      }
      if (!Buffer.from(value.sessionId).equals(Buffer.from(sessionId)) || value.retained.length !== Number(retained)) {
        throw new Error("SSZ payload belongs to a different constructor session or offer type");
      }
      const result = {
        namespace: toHex(value.namespace),
        generation: quantity(value.generation),
        leaseMs: value.leaseMs,
        ready: value.leaseMs > 0,
        orderMetadata: {
          version: 1,
          orderIds: value.orderIds.map((id) => toHex(id)),
          doNotOfferBefore: value.doNotOfferBefore,
        },
        payload: new SessionSszPayload(value.payload),
      };
      if (!offer) return {id: value.id, result};
      return {
        id: value.id,
        result: {
          ...result,
          retainedOfferVersion: 1,
          offerId,
          currentGeneration: quantity(offer.currentGeneration),
          parentHash: toHex(offer.parentHash),
          parentBeaconBlockRoot: toHex(offer.parentBeaconBlockRoot),
          blockHash: toHex(offer.blockHash),
          slot: quantity(offer.slot),
        },
      };
    },
  };
}
