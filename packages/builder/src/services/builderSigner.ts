import {BeaconConfig} from "@lodestar/config";
import {PublicKey, SecretKey} from "@lodestar/native/blst";
import {getExecutionPayloadBidSigningRoot, getExecutionPayloadEnvelopeSigningRoot} from "@lodestar/state-transition";
import {ExecutionPayloadEnvelope, SignedExecutionPayloadEnvelope, gloas} from "@lodestar/types";

export type Keypair = {publicKey: PublicKey; secretKey: SecretKey};

export class BuilderSigner {
  readonly config: BeaconConfig;
  private readonly keypair: Keypair;

  constructor(
    config: BeaconConfig,
    keypair: Keypair,
    private readonly assertCanSign?: () => void
  ) {
    this.config = config;
    this.keypair = keypair;
  }

  signExecutionPayloadEnvelope(envelope: ExecutionPayloadEnvelope): SignedExecutionPayloadEnvelope {
    this.assertCanSign?.();
    const signingRoot = getExecutionPayloadEnvelopeSigningRoot(this.config, envelope);

    return {
      message: envelope,
      signature: this.keypair.secretKey.sign(signingRoot).toBytes(),
    };
  }

  signExecutionPayloadBid(bid: gloas.ExecutionPayloadBid): gloas.SignedExecutionPayloadBid {
    this.assertCanSign?.();
    const signingRoot = getExecutionPayloadBidSigningRoot(this.config, bid);

    return {
      message: bid,
      signature: this.keypair.secretKey.sign(signingRoot).toBytes(),
    };
  }

  getPubkeyHex(): string {
    return this.keypair.publicKey.toHex();
  }
}
