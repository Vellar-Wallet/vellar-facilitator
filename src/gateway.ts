import { BatchFacilitatorClient } from "@circle-fin/x402-batching/server";
import type { SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import {
  isGatewayBatchPayment,
  withTimeout,
  type GatewayClientLike,
  type GatewaySettlementProvider,
} from "./gatewayCore.js";

/**
 * Circle Gateway Nanopayments as an OPT-IN settlement provider.
 *
 * Vellar's native path settles each payment on Stellar through the channel
 * pool in src/facilitator.ts. Circle documents a second path for facilitator
 * operators ("Integrate nanopayments into your existing facilitator",
 * developers.circle.com/gateway/nanopayments/howtos/facilitator-integration):
 * keep the existing on-chain handler, and route a payment to Circle Gateway
 * when its requirements are a Gateway batch payment, which Circle marks with
 * `extra.name === "GatewayWalletBatched"`. Gateway then verifies the buyer's
 * signed authorization against their Gateway balance and settles in batches
 * on Arc (and the other chains Gateway supports), gas-free for the buyer.
 *
 * THIS FILE IMPORTS THE CIRCLE SDK. server.ts therefore loads it only through a
 * dynamic import, and only when GATEWAY_FACILITATOR_URL is set. Anything that
 * must be available without the SDK lives in src/gatewayCore.ts.
 *
 * The router sits in front of the Stellar-specific pipeline in src/server.ts,
 * not inside it: that pipeline (XDR parsing, the sponsor balance guard,
 * channel-pool acquire/release, spend policy in stroops, bond registration) is
 * Stellar machinery with no meaning for an EIP-3009-style Gateway
 * authorization, and Gateway does its own screening and settlement accounting.
 * The operator kill switch is the one pipeline gate that DOES apply, and
 * server.ts enforces it on the Gateway path too.
 */

/** How long we wait on Circle before giving up. Settle is documented as
 *  low-latency, so this is generous rather than tight. */
export const DEFAULT_GATEWAY_TIMEOUT_MS = 15_000;

export interface GatewayProviderOptions {
  /** Circle Gateway API base URL, e.g. https://gateway-api-testnet.circle.com
   *  for Arc testnet. */
  url: string;
  /** Per-call deadline. Defaults to DEFAULT_GATEWAY_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Test seam. Production leaves this undefined and gets a real
   *  BatchFacilitatorClient. */
  client?: GatewayClientLike;
}

type SdkVerifyArgs = Parameters<BatchFacilitatorClient["verify"]>;

/** Adapt the real SDK client to the narrow interface.
 *
 *  The argument casts are deliberate and narrow, not a blanket
 *  `as unknown as`: @circle-fin/x402-batching bundles its own copy of the x402
 *  types, in which PaymentPayload.resource requires `description` and
 *  `mimeType`, while @x402/core (what the rest of this service uses) makes both
 *  optional. The payload is forwarded to Circle as JSON untouched, so this is a
 *  type-level difference only; we do not invent the missing fields. The result
 *  casts are no-ops in the SDK's default generic configuration. */
function adaptSdkClient(url: string): GatewayClientLike {
  const real = new BatchFacilitatorClient({ url });
  return {
    verify: (payload, requirements) =>
      real.verify(payload as SdkVerifyArgs[0], requirements as SdkVerifyArgs[1]) as Promise<VerifyResponse>,
    settle: (payload, requirements) =>
      real.settle(payload as SdkVerifyArgs[0], requirements as SdkVerifyArgs[1]) as Promise<SettleResponse>,
    getSupported: () => real.getSupported() as Promise<SupportedResponse>,
  };
}

export function createGatewayProvider(options: GatewayProviderOptions): GatewaySettlementProvider {
  const client = options.client ?? adaptSdkClient(options.url);
  const ms = options.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
  return {
    handles: isGatewayBatchPayment,
    verify: (payload, requirements) => withTimeout(client.verify(payload, requirements), ms, "verify"),
    settle: (payload, requirements) => withTimeout(client.settle(payload, requirements), ms, "settle"),
    getSupported: () => withTimeout(client.getSupported(), ms, "supported"),
  };
}
