import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from "@x402/core/types";

/**
 * SDK-free half of the Circle Gateway integration.
 *
 * Everything server.ts needs at import time lives here: the provider interface,
 * the batch-payment predicate, the /supported merge and the timeout helper.
 * The half that imports `@circle-fin/x402-batching` is src/gateway.ts, which
 * server.ts only loads (via dynamic import) when GATEWAY_FACILITATOR_URL is
 * set. That is what makes "Gateway unset" mean "the Circle SDK is never loaded":
 * a deployment that never enables Gateway cannot fail to boot because of it.
 */

/** Circle marks a Gateway batch payment with extra.name. Mirrors
 *  CIRCLE_BATCHING_NAME in @circle-fin/x402-batching; src/gateway.test.ts
 *  asserts the two stay equal, so an SDK rename fails a test, not production. */
export const GATEWAY_BATCH_NAME = "GatewayWalletBatched";

export function isGatewayBatchPayment(requirements: PaymentRequirements): boolean {
  const extra = (requirements as { extra?: Record<string, unknown> }).extra;
  return extra?.name === GATEWAY_BATCH_NAME;
}

/** The subset of BatchFacilitatorClient this integration calls. A narrow
 *  interface so tests can supply a fake without any network access. */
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

/** Thrown when a Gateway call exceeds its deadline. For settle the OUTCOME IS
 *  UNKNOWN (the request may still complete at Circle); the caller must retry
 *  with the same payload, which Gateway rejects as a replay if it already
 *  settled, rather than treating this as a definite failure. */
export class GatewayTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`Circle Gateway ${what} timed out after ${ms}ms`);
    this.name = "GatewayTimeoutError";
  }
}

/** The Circle client takes no timeout, so a hung Gateway would hold a /settle
 *  request until something upstream cuts it off. Race the call against a timer.
 *  This bounds how long WE wait; it does not cancel the in-flight request. */
export async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GatewayTimeoutError(what, ms)), ms);
  });
  try {
    return await Promise.race([p, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Structural subset of an x402 /supported response. Deliberately looser than
 *  @x402/core's SupportedResponse: facilitator.getSupported() types `network`
 *  as a plain string, Gateway's client as a CAIP-2 template literal, and this
 *  merge only needs to read and re-emit them. */
export interface SupportedLike {
  kinds: Array<{ x402Version: number; scheme: string; network: string; extra?: Record<string, unknown> }>;
  extensions: string[];
  signers: Record<string, string[]>;
}

/**
 * Merge Gateway's supported kinds into the Stellar facilitator's own
 * /supported response, as Circle's guide prescribes. Duplicates (same
 * x402Version, scheme and network) are dropped, keeping the first, so the
 * Stellar entries always win a collision.
 */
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
