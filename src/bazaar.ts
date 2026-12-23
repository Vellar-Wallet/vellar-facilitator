import { AsyncLocalStorage } from "node:async_hooks";
import type { x402Facilitator } from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { BAZAAR, extractDiscoveryInfo } from "@x402/extensions/bazaar";
import type { BazaarCatalog } from "./catalog.js";
import { verifyResourceOwnership, type OwnershipVerdict } from "./ownership.js";
import type { CatalogStore } from "./store.js";
import { logAuditEvent } from "./admin.js";

/** How long a voluntary-rotation marker stays consumable after settlement.
 *  Long enough to actually complete a rotation (re-point DNS, redeploy the
 *  endpoint to prove control from the new address) without leaving a
 *  forgotten marker live indefinitely. docs/proposal-voluntary-rotation.md
 *  §4 proposed this value; confirmed, not re-derived. */
const ROTATION_AUTHORIZATION_EXPIRY_MS = 72 * 60 * 60 * 1000;

/**
 * RFP gap #2 — EXTENSION-RESPONSES. What the cataloging hook below actually
 * decided, for a caller (server.ts's /settle handler) that has no other way
 * to see it: `onAfterSettle` runs INSIDE `facilitator.settle()`
 * (@x402/core facilitator/index.mjs — `await hook(resultContext)` before
 * `settle()` returns), and the hook swallows its own errors by design ("must
 * never affect settlement" — see the doc comment below). Its return value is
 * discarded by @x402/core, so there is no built-in channel back to the
 * caller. Same mechanism, same reasoning, as src/facilitator.ts's own
 * withChannelAcquisitionCapture and src/rpcstatus.ts's withRpcStatusCapture:
 * AsyncLocalStorage scoped per settle() call, because a module-level "last
 * outcome" variable would leak one concurrent request's cataloging result
 * onto another's response.
 *
 * Three distinct outcomes, not two — collapsing them would misinform a
 * seller reading the header:
 *  - no discovery extension on the payload at all -> "not attempted"
 *  - extension present, catalog upsert refused -> "attempted, rejected"
 *  - extension present, catalog upsert accepted -> "attempted, cataloged"
 * (whether this was the resource's first catalog entry or an update to an
 * existing one — both count as "cataloged" from a seller's point of view).
 *
 * Deliberately NOT included: tryDisplace and reverify. Both are
 * fire-and-forget in the hook below (`void ... .catch(...)`) precisely so
 * they never delay the settle response — so they are guaranteed to still be
 * in flight, or not yet started, at the moment this capture is read. Reporting
 * their outcome here would be reporting a result that does not exist yet.
 */
export type CatalogOutcomeReason =
  | "no_discovery_extension"
  | "invalid_payto"
  | "ownership_tombstone_mismatch"
  | "unbound_payto"
  | "schema_validation_failed"
  | "binding_refused"
  | "invalid_tool_name"
  | "unroutable_resource_url"
  | "cataloging_error";

export interface CatalogOutcome {
  cataloged: boolean;
  reason?: CatalogOutcomeReason;
}

const catalogOutcomeStore = new AsyncLocalStorage<{ outcome?: CatalogOutcome }>();

/**
 * Runs `fn` (a call to `facilitator.settle(...)`) with a fresh capture slot,
 * returning its value alongside whatever cataloging outcome the
 * `onAfterSettle` hook recorded during that call — `undefined` when the hook
 * never ran at all (e.g. settlement failed before `afterSettleHooks` fire,
 * which @x402/core only runs on the success path).
 */
export async function withCatalogOutcomeCapture<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; catalogOutcome: CatalogOutcome | undefined }> {
  return catalogOutcomeStore.run({}, async () => {
    const value = await fn();
    return { value, catalogOutcome: catalogOutcomeStore.getStore()?.outcome };
  });
}

/** Injectable for tests; production uses the SSRF-guarded 402-challenge fetch. */
/** G-1: takes the resource's whole BOUND set, so a merchant with a rotated
 * address (runbook §1 appends rather than replaces) is settled in one fetch. */
type OwnershipVerifier = (resourceUrl: string, payTos: string[]) => Promise<OwnershipVerdict>;

export interface RegisterBazaarOptions {
  /** Layer 2 verifier. Defaults to the real SSRF-guarded fetch; unset in tests
   * or when Layer 2 is disabled leaves entries at TOFU-only (unverified). */
  verifyOwnership?: OwnershipVerifier;
  /** Operator Console audit log. Undefined (the default, and every existing
   *  test's call) means catalog_upsert/catalog_rejected are simply never
   *  written — this hook's behavior is otherwise completely unchanged, same
   *  "absent means off" posture as every other Operator Console wiring
   *  point. */
  auditStore?: CatalogStore;
  /**
   * Voluntary rotation (docs/proposal-voluntary-rotation.md), fixed in review
   * of #112: the facilitator's OWN designated marker address, scheme, and
   * network. `extensions.rotation` on a settlement is only ever treated as a
   * real marker when that settlement's `requirements.payTo`/`scheme`/
   * `network` match this exactly — otherwise an ordinary purchase a
   * malicious seller relays to /settle could carry a forged rotation
   * extension and hijack a verified listing purely by being the one
   * submitting someone else's payment (see authorizeRotation's own doc
   * comment for the full attack). `payTo` undefined (the default — no
   * CATALOG_DB_URL-backed deployment sets one yet) disables voluntary
   * rotation entirely: every `extensions.rotation` is ignored and
   * warn-logged, same fail-closed posture as the rest of this gate.
   */
  rotationMarker?: { payTo: string | undefined; scheme: string; network: string };
}

/**
 * Wires Bazaar discovery into the facilitator:
 *
 * - registers the official BAZAAR extension so GET /supported advertises
 *   `extensions: ["bazaar"]` to sellers and clients;
 * - catalogs resources automatically from payment traffic: when a payment
 *   SETTLES successfully and its payload carries the bazaar discovery
 *   extension, the resource is upserted into the catalog.
 *
 * Catalog-on-settle (not on verify) is deliberate: a resource enters the
 * public catalog only after at least one real payment settled on-chain for
 * it, which keeps unpaid/spammed declarations out. extractDiscoveryInfo is
 * the official trust-boundary helper — it validates the extension against
 * its schema, drops unsafe routeTemplates (catalog poisoning), and
 * sanitizes serviceName/tags/iconUrl.
 *
 * Cataloging must never affect settlement: the hook swallows its own errors.
 */
/** What the after-settle hook receives, and what a non-Stellar rail (Circle
 *  Gateway) hands in itself, since it never runs through facilitator.settle(). */
export interface SettledPayment {
  paymentPayload: PaymentPayload;
  requirements: PaymentRequirements;
  result: SettleResponse;
}

export interface BazaarHandle {
  /** The exact catalog-on-settle logic the Stellar after-settle hook runs.
   *  Never throws: it swallows and records its own failures. Call it inside
   *  withCatalogOutcomeCapture to read back what it decided. */
  catalogSettlement(ctx: SettledPayment): Promise<void>;
}

export function registerBazaar(
  facilitator: x402Facilitator,
  catalog: BazaarCatalog,
  options: RegisterBazaarOptions = {},
): BazaarHandle {
  facilitator.registerExtension(BAZAAR);
  const verifyOwnership = options.verifyOwnership ?? verifyResourceOwnership;
  const auditStore = options.auditStore;
  const rotationMarker = options.rotationMarker;

  const catalogSettlement = async ({ paymentPayload, requirements, result }: SettledPayment): Promise<void> => {
    try {
      if (!result.success) return;

      // Voluntary rotation (docs/proposal-voluntary-rotation.md). Checked
      // BEFORE extractDiscoveryInfo, deliberately: a marker settlement pays
      // the facilitator's OWN designated marker address and carries NO
      // Bazaar discovery extension, so it would never survive the
      // `if (!discovered) return` below. This is not a discovery-catalog
      // concern at all — it reads its own extension key directly off the
      // settled payload, independent of whether Bazaar's extension is
      // present.
      //
      // GATE, fixed in review of #112: `extensions.rotation` is UNSIGNED
      // client-echoed content, exactly as forgeable as any other extension
      // payload. Without checking what this settlement actually paid FOR,
      // `/settle` is called with the buyer's payload by whoever submits
      // it — ordinarily the seller — so a malicious seller relaying an
      // ordinary purchase from owner A could attach a forged
      // `extensions.rotation { oldPayTo: A, newPayTo: <themselves> }` to A's
      // own payload and walk away with a 72h authorization, despite A never
      // intending to rotate anything. Checked HERE, before
      // authorizeRotation is even called, so a rotation extension on any
      // payment other than a real marker settlement is ignored and
      // warn-logged rather than silently dropped — authorizeRotation itself
      // re-checks the same three fields (its own doc comment explains why
      // the gate lives in both places), so this is defense in depth, not
      // the only check.
      //
      // Fire-and-forget, same contract as tryDisplace/reverify below: this
      // must never delay or fail the settle response, which has already gone
      // on-chain by the time this hook runs.
      const rotation = paymentPayload.extensions?.rotation;
      if (rotation && typeof rotation === "object") {
        if (
          !rotationMarker?.payTo ||
          requirements.payTo !== rotationMarker.payTo ||
          requirements.scheme !== rotationMarker.scheme ||
          requirements.network !== rotationMarker.network
        ) {
          console.warn(
            `[bazaar] rotation extension ignored: this settlement paid ${requirements.payTo} ` +
              `(scheme "${requirements.scheme}", network "${requirements.network}"), not the configured ` +
              `marker address (${rotationMarker?.payTo ?? "<none configured>"}, scheme ` +
              `"${rotationMarker?.scheme ?? "<none>"}", network "${rotationMarker?.network ?? "<none>"}") — ` +
              `only a real marker settlement may carry a rotation extension`,
          );
        } else {
          const r = rotation as Record<string, unknown>;
          // `resourceUrl`, not a pre-canonicalized key — authorizeRotation
          // canonicalizes internally, the same contract every other entry
          // point into the catalog (upsertFromPayment, tryDisplace) already
          // uses. A client sending an already-canonical key would still work
          // (canonicalization is idempotent), but the field name states the
          // actual contract rather than an implementation detail.
          if (
            typeof r.resourceUrl === "string" &&
            typeof r.oldPayTo === "string" &&
            typeof r.newPayTo === "string" &&
            typeof r.nonce === "string"
          ) {
            void catalog
              .authorizeRotation(
                r.resourceUrl,
                result.payer,
                r.oldPayTo,
                r.newPayTo,
                r.nonce,
                Date.now(),
                Date.now() + ROTATION_AUTHORIZATION_EXPIRY_MS,
                { payTo: requirements.payTo, scheme: requirements.scheme, network: requirements.network },
                rotationMarker,
              )
              .catch((err) => {
                console.warn(`[bazaar] rotation authorization failed for ${r.resourceUrl}:`, err);
              });
          }
        }
      }

      const discovered = extractDiscoveryInfo(paymentPayload, requirements);
      if (!discovered) {
        // A real, distinct outcome — not "capture never ran". The hook DID
        // run and DID look for a discovery extension; there just wasn't one
        // to catalog. Recorded so EXTENSION-RESPONSES can tell this apart
        // from "the extension was present and got rejected".
        const slot = catalogOutcomeStore.getStore();
        if (slot) slot.outcome = { cataloged: false, reason: "no_discovery_extension" };
        return;
      }
      // AWAITED, and this is load-bearing. The ownership write must commit before
      // anything treats the URL as bound (see catalog.bindOwnership). We are
      // already past settlement here — @x402/core calls this hook AFTER the
      // payment is on-chain — so the wait costs one round trip on the settle
      // RESPONSE and cannot delay or fail the payment itself.
      const outcome: CatalogOutcome = { cataloged: false };
      await catalog.upsertFromPayment(discovered, requirements, outcome);
      const slot = catalogOutcomeStore.getStore();
      if (slot) slot.outcome = outcome;
      // Operator Console audit log — ONE call site covering every accept/
      // reject branch inside upsertFromPayment, via the SAME outcome
      // out-param EXTENSION-RESPONSES already reads two lines up. Not
      // awaited: this hook already runs after settlement is on-chain (see
      // this function's own header comment — @x402/core calls onAfterSettle
      // post-settlement), so a slow audit write here would add latency to
      // the settle RESPONSE for no correctness benefit; catalog events are
      // not the durability-over-latency category settlement outcomes are
      // (see admin.ts's header comment for that distinction). logAuditEvent
      // itself swallows write failures, so this can never throw into the
      // hook's own try/catch below.
      if (auditStore) {
        void logAuditEvent(
          auditStore,
          {
            action: outcome.cataloged ? "catalog_upsert" : "catalog_rejected",
            detail: outcome.cataloged
              ? { resourceUrl: discovered.resourceUrl, payTo: requirements.payTo, network: requirements.network }
              : { resourceUrl: discovered.resourceUrl, reason: outcome.reason },
          },
          console,
        );
      }
      // Settlement ground truth (trust layer): count the settlement and the
      // distinct payer against the cataloged resource.
      //
      // G-4: this runs even when the upsert above was REJECTED, which is how a
      // refused F11 hijack used to inflate the victim entry's stats. The payTo
      // is now passed through and the catalog refuses any that is not bound, so
      // the ordering here is no longer load-bearing for correctness.
      catalog.recordSettlement(discovered.resourceUrl, result.payer, requirements.payTo);

      // Fix 0 Layer 2, extended by G-1: verify ownership against the resource's
      // own 402 challenge — on the first catalog of a URL, AND on any later
      // settlement by the bound owner while the entry is still unverified.
      //
      // The second case is the one bindLoadedEntry's comment always claimed
      // existed: `verifiedOwner` is never restored from disk (RA-9), so without
      // it a restored entry served ownerVerified:false forever and
      // verified_only=true returned an empty catalog.
      //
      // FIRE-AND-FORGET IS LOAD-BEARING, not stylistic: @x402/core AWAITS this
      // hook (facilitator/index.mjs `await hook(resultContext)`), so anything
      // awaited here delays the settle response. Settlement must never wait on,
      // nor fail because of, a merchant's endpoint. `void` + `.catch()` is what
      // guarantees that; do not "clean it up" into an await.
      //
      // All gating (bound-owner check, cooldowns, in-flight dedupe, templated
      // and empty-binding skips) lives in catalog.reverify, which reads the
      // binding internally. The binding is deliberately NOT passed in or handed
      // out — entry.boundPayTo aliases the ownership tombstone, so exposing it
      // would put a durable rebinding primitive one `.push()` away.
      // G-2 displacement: a claimant who can PROVE ownership takes an unverified
      // binding. Same fire-and-forget contract as reverify, and for the same
      // reason — this probes a merchant's endpoint, and settlement must never
      // wait on it. The two are mutually exclusive in practice: reverify only
      // acts when the settler IS bound, tryDisplace only when they are NOT.
      void catalog
        .tryDisplace(discovered.resourceUrl, requirements.payTo, requirements, discovered, verifyOwnership)
        .catch((err) => {
          console.warn(`[bazaar] displacement check failed for ${discovered.resourceUrl}:`, err);
        });

      void catalog
        .reverify(discovered.resourceUrl, requirements.payTo, verifyOwnership)
        .catch((err) => {
          // Verification problems degrade to unverified, never surface.
          console.warn(`[bazaar] ownership verification failed for ${discovered.resourceUrl}:`, err);
        });
    } catch (err) {
      console.error("[bazaar] cataloging failed (settlement unaffected):", err);
      // Fail safe, per the RFP security requirements: an unexpected throw
      // must not silently look like "cataloging never ran" (which would omit
      // the header entirely, indistinguishable from an early-exit /settle
      // path) nor leak err's message (could carry internal detail — stack
      // traces, file paths, library internals) into a response header. A
      // fixed, generic reason only — never err.message.
      const slot = catalogOutcomeStore.getStore();
      if (slot && !slot.outcome) slot.outcome = { cataloged: false, reason: "cataloging_error" };
    }
  };

  facilitator.onAfterSettle(catalogSettlement);
  return { catalogSettlement };
}
