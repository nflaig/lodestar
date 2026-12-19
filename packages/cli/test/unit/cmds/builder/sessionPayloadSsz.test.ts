import {createHash} from "node:crypto";
import {once} from "node:events";
import {type ServerResponse, createServer} from "node:http";
import {describe, expect, it, onTestFinished} from "vitest";
import {JsonRpcHttpClient} from "@lodestar/beacon-node";
import {type BuildRequest, PayloadSourceNotReady} from "@lodestar/builder";
import {ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toHex, toRootHex} from "@lodestar/utils";
import {SessionPayloadSource} from "../../../../src/cmds/builder/sessionPayloadSource.js";
import {SessionPayloadEnvelope, sessionSsz} from "../../../../src/cmds/builder/sessionPayloadSsz.js";

const media = "application/vnd.zbuilder.payload.v1+ssz";
const instance = "00112233445566778899aabbccddeeff";
const primaryId = `begin-${instance}-2`;
const alternateId = `begin-${instance}-3`;
const signal = new AbortController().signal;

// Deliberately independent of the Zig fixtures, including values above 2^53.
function vector(retained = false) {
  const value = SessionPayloadEnvelope.defaultValue();
  value.sessionId = Buffer.from(primaryId);
  value.namespace = Buffer.alloc(16, 0x33);
  value.id = 7;
  value.generation = 0x100000000000001n;
  value.leaseMs = 250;
  value.orderIds = [Buffer.alloc(32, 0x55)];
  value.doNotOfferBefore = 1005;
  value.payload.blockValue = (1n << 200n) + 19n;
  value.payload.executionRequests = [Buffer.concat([Buffer.from([1]), Buffer.alloc(76, 0x22)])];
  const payload = value.payload.payload;
  payload.extraData = Buffer.from("abc");
  payload.transactions = ssz.gloas.Transactions.fromJson(["0x02aa", "0x012244"]);
  payload.withdrawals = [{index: 2, validatorIndex: 3, amount: 42n, address: Buffer.alloc(20, 0x77)}];
  payload.slotNumber = 1234;
  payload.blockAccessList = Buffer.from([0xc0]);
  if (retained)
    value.retained = [
      {
        instance: Buffer.alloc(16, 0x11),
        serial: 42n,
        currentGeneration: value.generation,
        parentHash: payload.parentHash,
        parentBeaconBlockRoot: Buffer.alloc(32, 0x88),
        blockHash: payload.blockHash,
        slot: 1234n,
      },
    ];
  return value;
}

type Vector = ReturnType<typeof vector>;

async function start(reply: (res: ServerResponse, value: Vector, i: number) => void, enabled = true) {
  const reads: {method: string; accept?: string; params: string[]}[] = [];
  const released: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const {id, method, params} = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    if (method === "zbuilder_releasePayloadOfferV1") {
      released.push(params[0]);
      res.end(JSON.stringify({jsonrpc: "2.0", id, result: true}));
    } else if (method.startsWith("zbuilder_begin")) {
      const sessionId = method === "zbuilder_beginAlternateV2" ? alternateId : primaryId;
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId,
            orderGenerationVersion: 1,
            retainedOfferVersion: 1,
            alternateSessionVersion: 2,
          },
        })
      );
    } else {
      const alternate = method === "zbuilder_getRetainedPayloadV1";
      const value = vector(alternate);
      value.sessionId = Buffer.from(params[0]);
      if (alternate) value.retained[0].instance = Buffer.from(instance, "hex");
      value.id = id;
      reads.push({method, accept: req.headers.accept, params});
      reply(res, value, reads.length);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  const source = new SessionPayloadSource(
    "test",
    (signal) => new JsonRpcHttpClient([`http://127.0.0.1:${address.port}`], {signal}),
    {
      constructorSsz: enabled,
      boundedAlternates: true,
      retainedAlternateOffers: true,
    }
  );
  const root = toRootHex(Buffer.alloc(32));
  const request: BuildRequest = {
    fork: ForkName.gloas,
    forkchoiceState: {headBlockHash: root, safeBlockHash: root, finalizedBlockHash: root},
    payloadAttributes: {
      ...ssz.gloas.PayloadAttributes.defaultValue(),
      slotNumber: 1234,
      suggestedFeeRecipient: toHex(Buffer.alloc(20)),
      parentBeaconBlockRoot: Buffer.alloc(32, 0x88),
      withdrawals: vector().payload.payload.withdrawals,
    },
  };
  const handle = await source.prepare(request, signal);
  return {source, request, handle, reads, released};
}

function binary(res: ServerResponse, value: Vector): void {
  res.setHeader("content-type", media);
  res.end(SessionPayloadEnvelope.serialize(value));
}

describe("constructor SSZ v1", () => {
  it.each([
    [false, "b43504c0693c1db2d392fa28efdd7302aa1d1b99a62b0fbda1fe25739bf0f286"],
    [true, "bff1f21d389f66650b268f83f9810151f953a721418996d576150419ad921176"],
  ] as const)("matches the native encoder, retained=%s", (retained, digest) => {
    const bytes = SessionPayloadEnvelope.serialize(vector(retained));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(digest);
    expect(() => sessionSsz(primaryId, !retained).decode(bytes)).toThrow();
    expect(() => sessionSsz(alternateId, retained).decode(bytes)).toThrow();
  });

  it("pins the native one-blob transaction, commitment, cell proofs and blob layout", () => {
    const value = vector();
    const infinity = Buffer.alloc(48);
    infinity[0] = 0xc0;
    // Signed by the native fixture for a single zero blob.
    value.payload.payload.transactions = ssz.gloas.Transactions.fromJson([
      "0x03f8860180020a83030d409400000000000000000000000000000000000030008080c002e1a0010657f37554c781402a22917dee2f75def7ab966d7b770905398eba3c44401401a0b5677927602db6f4b4baea075f58b04a7bd6690dc353a04d48f63919e85c8e24a006db8eba92f8e61272a7c3edc9a02765958d1b1be9129d5b89dd934bb8b5bc58",
    ]);
    value.payload.payload.blobGasUsed = 131072n;
    value.payload.blobsBundle = {
      commitments: [infinity],
      proofs: Array.from({length: 128}, () => infinity),
      blobs: [Buffer.alloc(131072)],
    };
    expect(createHash("sha256").update(SessionPayloadEnvelope.serialize(value)).digest("hex")).toBe(
      "cae971707fe715ff6b0710f6825e2670dce9b655178a42330d189d976e3a147a"
    );
  });

  it.each([true, false])("renews a full SSZ candidate with JSON, empty membership=%s", async (empty) => {
    const {source, handle, reads} = await start((res, v, n) => {
      if (empty) {
        v.orderIds = [];
        v.doNotOfferBefore = 0;
      }
      if (n === 1) return binary(res, v);
      res.end(
        JSON.stringify({
          id: v.id,
          jsonrpc: "2.0",
          result: {
            ready: true,
            generation: "0x100000000000001",
            leaseMs: 250,
            payload: null,
            orderMetadata: {
              version: 1,
              orderIds: v.orderIds.map((x) => toHex(x)),
              doNotOfferBefore: v.doNotOfferBefore,
            },
          },
        })
      );
    });
    const first = await source.getPayload(handle, signal);
    expect(first.executionPayloadValue).toBe((1n << 200n) + 19n);
    expect(first.executionRequests.withdrawals).toHaveLength(1);
    expect(first.executionPayload.transactions.length).toBe(2);
    expect(first.offerEligibility?.lease.ready).toBe(true);
    expect(first.orderMetadata?.doNotOfferBefore).toBe(empty ? 0 : 1005);
    expect(await source.getPayload(handle, signal)).toBe(first);
    expect(reads[0].accept).toBe(media + ", application/json");
    expect(reads[1].params).toEqual([primaryId, toHex(first.executionPayload.blockHash), "0x100000000000001"]);
  });

  it.each([true, false])("accepts a legacy JSON reply with opt-in %s", async (enabled) => {
    const {source, handle, reads} = await start((res, v) => {
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: v.id,
          result: {ready: false, generation: "0x1", leaseMs: 250, payload: null},
        })
      );
    }, enabled);
    await expect(source.getPayload(handle, signal)).rejects.toBeInstanceOf(PayloadSourceNotReady);
    expect(reads[0].accept?.includes(media)).toBe(enabled);
  });

  it.each([
    "wrong id",
    "wrong session",
    "parent",
    "order ids",
    "content type",
    "truncated",
    "size",
    "blob",
    "lease",
    "requests",
    "generation",
  ])("invalidates the prior lease on %s without retrying", async (fault) => {
    const {source, handle, reads} = await start((res, v, n) => {
      if (n === 1) return binary(res, v);
      if (fault === "wrong id") v.id++;
      if (fault === "wrong session") v.sessionId = Buffer.from(alternateId);
      if (fault === "parent") v.payload.payload.parentHash = Buffer.alloc(32, 1);
      if (fault === "order ids") v.orderIds.push(v.orderIds[0]);
      if (fault === "blob") v.payload.payload.blobGasUsed = 131072n;
      if (fault === "lease") v.leaseMs = 251;
      if (fault === "generation") v.generation--;
      if (fault === "requests") v.payload.executionRequests = [Buffer.from([1])];
      if (fault === "content type") {
        res.setHeader("content-type", "application/octet-stream");
        res.end(JSON.stringify({jsonrpc: "2.0", id: v.id, result: {ready: false}}));
        return;
      }
      if (fault === "truncated" || fault === "size") {
        res.setHeader("content-type", media);
        if (fault === "size") res.setHeader("content-length", String((32 << 20) + 1));
        res.end(Buffer.alloc(12));
        return;
      }
      binary(res, v);
    });
    const first = await source.getPayload(handle, signal);
    await expect(source.getPayload(handle, signal)).rejects.toThrow(
      fault === "content type" ? /content type/ : undefined
    );
    expect(first.offerEligibility?.lease.ready).toBe(false);
    expect(reads).toHaveLength(2);
  });

  it.each(["valid", "binding", "session", "id", "requests", "foreign", "unrelated"])(
    "cleans up only the matching retained grant on %s",
    async (fault) => {
      const {source, request, released, reads} = await start((res, v) => {
        if (fault === "binding" || fault === "unrelated") v.retained[0].parentBeaconBlockRoot = Buffer.alloc(32, 1);
        if (fault === "session") v.sessionId = Buffer.from(primaryId);
        if (fault === "id" || fault === "unrelated" || fault === "foreign") v.id++;
        if (fault === "foreign") v.retained[0].instance = Buffer.alloc(16, 1);
        if (fault === "requests") v.payload.executionRequests = [Buffer.from([1])];
        binary(res, v);
      });
      const handle = await source.prepare({...request, requireRetainedOffer: true}, signal);
      const offer = `offer-${instance}-42`;
      if (fault !== "valid") await expect(source.getPayload(handle, signal)).rejects.toThrow();
      else {
        const payload = await source.getPayload(handle, signal);
        expect(payload.offerEligibility?.retained?.id).toBe(offer);
        expect(payload.offerEligibility?.lease.ready).toBe(true);
        await source.releaseOffer(payload, signal);
      }
      expect(released).toEqual(fault === "foreign" || fault === "unrelated" ? [] : [offer]);
      expect(reads).toHaveLength(1);
    }
  );

  it("never discards the previous validated offer on a mismatched reply", async () => {
    const {source, request, released} = await start((res, v, n) => {
      if (n > 1) v.id++;
      binary(res, v);
    });
    const handle = await source.prepare({...request, requireRetainedOffer: true}, signal);
    const previous = await source.getPayload(handle, signal);
    await expect(source.getPayload(handle, signal)).rejects.toThrow("RPC response ID mismatch");
    expect(released).toEqual([]);
    await source.releaseOffer(previous, signal);
    expect(released).toEqual([`offer-${instance}-42`]);
  });
});
