import { BatchFacilitatorClient, isBatchPayment } from "@circle-fin/x402-batching/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from "@x402/core/types";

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
 * Nothing here runs unless GATEWAY_FACILITATOR_URL is set (src/config.ts).
 * With it unset, buildServer receives no provider and every route behaves
 * exactly as it did before this file existed.
 *
 * The router deliberately sits in front of the Stellar-specific pipeline in
 * src/server.ts, not inside it: that pipeline (XDR parsing, the sponsor
 * balance guard, channel-pool acquire/release, spend policy in stroops, bond
 * registration) is all Stellar machinery that has no meaning for an
 * EIP-3009-style Gateway authorization, and Gateway does its own screening
 * and settlement accounting.
 */

/** The subset of BatchFacilitatorClient this module calls. A narrow interface
 *  so tests can supply a fake without any network access. */
export interface GatewayClientLike {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
  getSupported(): Promise<SupportedResponse>;
}

export interface GatewaySettlementProvider {
  /** True when these requirements are a Circle Gateway batch payment and must
   *  be routed to Gateway instead of the Stellar pipeline. */
  handles(requirements: PaymentRequirements): boolean;
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  /** Gateway's settle() is itself low-latency and guarantees settlement, so
   *  it is called directly, not after a separate verify (Circle's guidance). */
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
  getSupported(): Promise<SupportedResponse>;
}

export interface GatewayProviderOptions {
  /** Circle Gateway API base URL, e.g. https://gateway-api-testnet.circle.com
   *  for Arc testnet. */
  url: string;
  /** Test seam. Production leaves this undefined and gets a real
   *  BatchFacilitatorClient. */
  client?: GatewayClientLike;
}

export function createGatewayProvider(options: GatewayProviderOptions): GatewaySettlementProvider {
  const client: GatewayClientLike =
    options.client ??
    (new BatchFacilitatorClient({ url: options.url }) as unknown as GatewayClientLike);
  return {
    handles: (requirements) => isBatchPayment(requirements as { extra?: Record<string, unknown> }),
    verify: (payload, requirements) => client.verify(payload, requirements),
    settle: (payload, requirements) => client.settle(payload, requirements),
    getSupported: () => client.getSupported(),
  };
}

/**
 * Merge Gateway's supported kinds into the Stellar facilitator's own
 * /supported response, as Circle's guide prescribes: kinds, extensions and
 * signers from each side combined into one response. Duplicates (same
 * x402Version, scheme and network) are dropped, keeping the first, so the
 * Stellar entries always win a collision.
 */
/** Structural subset of an x402 /supported response. Deliberately looser than
 *  @x402/core's SupportedResponse: facilitator.getSupported() types `network`
 *  as a plain string, Gateway's client as a CAIP-2 template literal, and this
 *  merge only needs to read and re-emit them. */
export interface SupportedLike {
  kinds: Array<{ x402Version: number; scheme: string; network: string; extra?: Record<string, unknown> }>;
  extensions: string[];
  signers: Record<string, string[]>;
}

export function mergeSupported<T extends SupportedLike>(base: T, gateway: SupportedLike): T {
  const seen = new Set<string>();
  const kinds = [...base.kinds, ...gateway.kinds].filter((k) => {
    const key = `${k.x402Version}|${k.scheme}|${k.network}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }) as T["kinds"];
  const signers: Record<string, string[]> = { ...base.signers };
  for (const [family, addrs] of Object.entries(gateway.signers ?? {})) {
    signers[family] = [...new Set([...(signers[family] ?? []), ...addrs])];
  }
  return {
    ...base,
    kinds,
    extensions: [...new Set([...(base.extensions ?? []), ...(gateway.extensions ?? [])])],
    signers,
  };
}
