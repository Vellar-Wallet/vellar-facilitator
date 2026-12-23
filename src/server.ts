import Fastify, { type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import helmet from "@fastify/helmet";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import { Networks, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { getNetworkPassphrase } from "@x402/stellar";
import type { Network, PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { loadConfig } from "./config.js";
import { buildFacilitator, withChannelAcquisitionCapture, type BuiltFacilitator } from "./facilitator.js";
import { LibsqlCatalogStore } from "./store.js";
import { defaultRpcFor, horizonUrlFor, networkPassphraseFor } from "./rpc-defaults.js";
import { installRpcStatusCapture, withRpcStatusCapture } from "./rpcstatus.js";
import { withSkewRetry } from "./retry.js";
import { BazaarCatalog } from "./catalog.js";
import { registerBazaar, withCatalogOutcomeCapture, type CatalogOutcome } from "./bazaar.js";
import { verifyResourceOwnership } from "./ownership.js";
import {
  annotateTrust,
  filterVerifiedOnly,
  rerankVerifiedFirst,
  type TrustedDiscoveryResource,
  type TrustResolver,
} from "./trust.js";
import { annotatePayability, filterPayableOnly, type PayabilityResolver } from "./payability.js";
import { createSpendPolicy, type SpendPolicy } from "./policy.js";
import { BalanceGuard } from "./balance.js";
import { createChannelMonitor } from "./channelMonitor.js";
import { registerSettlement, type BondEscrowOptions } from "./bond.js";
import {
  registry as metricsRegistry,
  setPoolGauges,
  setCatalogSize,
  setUptimeSeconds,
  setReverifyPending,
  incrementRateLimitRejectionsTotal,
  incrementSettleTotal,
  incrementSettleErrorsTotal,
  observeSettleDurationSeconds,
  incrementVerifyTotal,
} from "./metrics.js";
import type { CatalogStore } from "./store.js";
import {
  KillSwitch,
  ADMIN_SESSION_COOKIE,
  hasValidAdminCredential,
  logAuditEvent,
  startAlertPoller,
} from "./admin.js";
import { registerAdminRoutes } from "./adminRoutes.js";
import { GatewayTimeoutError, mergeSupported, type GatewaySettlementProvider } from "./gatewayCore.js";

interface FacilitatorRequestBody {
  x402Version?: number;
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
}

/** What the /settle idempotency guard caches and replays for a duplicate
 *  call: the full HTTP outcome, not just the JSON body — a cache hit must be
 *  indistinguishable from the original response, extension-responses header
 *  included, to a caller that can't otherwise tell it was deduped. */
interface SettleDedupResult {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
}

interface ListQuery {
  type?: string;
  payTo?: string;
  scheme?: string;
  network?: string;
  extensions?: string;
  limit?: string;
  offset?: string;
  /** Trust-layer filter: "true" keeps only verification-verified entries. */
  verified_only?: string;
  /** Payability filter: "true" drops not_payable accepts entries (keeping
   *  payable and unknown ones visible), and drops a listing entirely only if
   *  nothing remains. See filterPayableOnly's own doc comment for why this
   *  has no honest-refusal 400 the way verified_only does — there is no
   *  deployment-level "unavailable" state for this check. */
  payable_only?: string;
  /** Vellar extension (not an x402 spec filter): keep only listings with an
   *  accepts entry for this exact asset. Validated by parseAssetFilter. */
  asset?: string;
}

/** `asset` is OMITTED deliberately, alongside `offset`. SearchQuery inherits
 *  from ListQuery, so a field added there silently reaches /discovery/search
 *  too — and search is explicitly out of scope for the asset filter. Naming it
 *  in the Omit is what makes that exclusion survive the next edit to ListQuery,
 *  instead of depending on someone remembering. */
interface SearchQuery extends Omit<ListQuery, "offset" | "asset"> {
  query?: string;
  cursor?: string;
}

export interface HardeningOptions {
  /** Per-IP requests/minute (default 60). /health is always exempt. */
  rateMaxPerMinute?: number;
  /** Max body bytes for /verify and /settle (default 32 KiB). */
  bodyLimitBytes?: number;
}

/** Operator Console wiring — see buildServer's own `admin` parameter doc. */
export interface AdminOptions {
  adminSecret: string;
  /** Signs the session cookie GET /admin's login flow sets. Independent of
   *  adminSecret: this is @fastify/cookie's own HMAC signing key, never
   *  transmitted anywhere, and rotating it invalidates every existing
   *  session cookie without touching adminSecret itself. Falls back to
   *  adminSecret when unset (fine for a single-operator deployment; a
   *  multi-secret setup should set its own). */
  cookieSecret?: string;
  killSwitch: KillSwitch;
  store: CatalogStore;
}

/**
 * Rate-limit bucket key: the rightmost X-Forwarded-For entry, which on Render is
 * the address its proxy observed and appended, and is therefore the one part of
 * the header a client cannot forge. Exported for the D4 tests.
 *
 * `xff` is whatever Node parsed the header into: a string, an array when the
 * header appeared more than once, or undefined. All three are handled, and the
 * array case takes the last element of the last header for the same
 * rightmost-wins reason.
 */
export function rateLimitKeyFor(xff: string | string[] | undefined, fallback: string): string {
  const raw = Array.isArray(xff) ? xff[xff.length - 1] : xff;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parts = raw.split(",");
    const rightmost = parts[parts.length - 1]!.trim();
    if (rightmost !== "") return stripPort(rightmost);
  }
  return stripPort(fallback);
}

/**
 * Drop a trailing port. IPv4 and hostname forms carry it as `addr:port`; a
 * bracketed IPv6 carries it as `[addr]:port`. A BARE IPv6 (`2001:db8::1`) is
 * all colons and has no port to strip, so it must be returned untouched, which
 * is what the bracket and single-colon checks below distinguish.
 */
function stripPort(addr: string): string {
  const bracketed = /^\[(.+)\](?::\d+)?$/.exec(addr);
  if (bracketed) return bracketed[1]!;
  const colons = addr.split(":").length - 1;
  if (colons === 1) return addr.slice(0, addr.indexOf(":"));
  return addr;
}

const DEFAULT_RATE_MAX = 60;
const DEFAULT_BODY_LIMIT = 32 * 1024;

/** Documented limits, exported so their RATIONALE is assertable — see
 * src/config.thresholds.test.ts. Read-only. */
export const SERVER_LIMITS = Object.freeze({
  defaultRateMaxPerMinute: DEFAULT_RATE_MAX,
  defaultBodyLimitBytes: DEFAULT_BODY_LIMIT,
  /** Largest real settlement envelope measured on-chain, in base64 chars. The
   * body limit is derived from this, not picked. */
  measuredMaxEnvelopeChars: 3_400,
});

export async function buildServer(
  // { facilitator, pool } — buildFacilitator's real return shape (Step 3,
  // docs/channel-pool-design.md §7). Reverted back from the Step 3
  // Option-A split (plain x402Facilitator) now that this function's own
  // /settle route needs `pool` directly, per Step 4 — the two travel
  // together as one concept everywhere they're actually used, so splitting
  // them at this boundary only to immediately need to rejoin them here
  // was Step 3's OWN deliberately temporary compromise, not a real design.
  built: BuiltFacilitator,
  catalog: BazaarCatalog,
  trust?: TrustResolver,
  policy?: SpendPolicy,
  hardening: HardeningOptions = {},
  balanceGuard?: BalanceGuard,
  /** CAIP-2 network id, echoed in conformant error bodies (G-13, spec §5.3
   *  marks it Required). The production call site passes config.network; the
   *  default keeps the many test call sites terse and is asserted to match. */
  network: string = "stellar:testnet",
  /** Set only when config.bondEscrowContractId is configured — undefined means
   *  bonding is entirely inactive and /settle behaves exactly as it did before this
   *  existed. See the bond-registration block in /settle for the full behavior. */
  bondEscrow?: BondEscrowOptions,
  /**
   * Operator Console. Undefined disables it entirely: no /admin/* route is
   * even registered, so a deployment that never set ADMIN_SECRET has zero
   * new attack surface — not "routes exist but always 401", genuinely
   * absent. Set only by the production boot path in this file's own
   * isDirectRun block, once config.adminSecret and a hydrated KillSwitch
   * both exist.
   */
  admin?: AdminOptions,
  /**
   * Item 2 — live payability check. Appended at the end rather than grouped
   * near `trust` above, to avoid reordering every existing positional call
   * site across the test suite. Undefined behaves exactly like `trust`
   * undefined does: discovery responses carry no payability annotation and
   * payable_only is simply never applied, rather than refusing anything —
   * there is no "unavailable" state for this check to refuse against (see
   * payability.ts's own doc comment on filterPayableOnly).
   */
  payability?: PayabilityResolver,
  /**
   * G-10 — Soroban RPC URL, for the fire-and-forget spend-reservation
   * reconciliation after a settlement submits. Appended at the end for the
   * same reason as `payability` above. Undefined means reconciliation
   * never runs: a reservation stays at its real SUBMITTED fee (adjusted by
   * `submittedFee`, which needs no RPC call) rather than the flat estimate
   * — still a real improvement over pre-G-10 accounting, just not adjusted
   * a second time down to the exact fee_charged.
   */
  rpcUrl?: string,
  /**
   * Voluntary rotation's marker address (docs/proposal-voluntary-rotation.md,
   * fixed in review of #112): the ONLY payTo a settlement's
   * `extensions.rotation` is ever honored against. Appended at the end for
   * the same reason as `payability`/`rpcUrl` above. Undefined disables
   * voluntary rotation entirely — `extensions.rotation` is ignored and
   * warn-logged on every settlement, same fail-closed posture as the rest
   * of this gate (see registerBazaar's own doc comment on why). The
   * production call site passes the sponsor's own public key, derived once
   * in the isDirectRun boot block below.
   */
  rotationMarkerPayTo?: string,
  /**
   * Circle Gateway Nanopayments provider (src/gateway.ts). Appended at the end
   * for the same reason as `rotationMarkerPayTo` above. Undefined means Gateway
   * is entirely inactive: /verify, /settle and /supported behave exactly as
   * they did before it existed. When set, a request whose paymentRequirements
   * are a Gateway batch payment is routed to Circle and never touches the
   * Stellar pipeline (XDR parsing, channel pool, sponsor spend, bonding).
   */
  gateway?: GatewaySettlementProvider,
) {
  const { facilitator, pool } = built;
  // G-10 — one shared RPC client for reconciliation's getTransaction calls.
  // Lazily undefined when rpcUrl is not provided, matching every other
  // optional capability in this function (trust, payability, admin): the
  // reconciliation step below simply never fires rather than throwing.
  const facilitatorRpcServer = rpcUrl ? new rpc.Server(rpcUrl) : undefined;
  const bodyLimit = hardening.bodyLimitBytes ?? DEFAULT_BODY_LIMIT;
  // /settle idempotency guard (2026-09-19 incident: a dashboard double-click
  // fired two independent /settle calls carrying the SAME signed transaction
  // envelope 29s apart. The first settled on-chain in 34s; the second, with
  // no dedup anywhere in this handler or in @x402/stellar, independently
  // re-ran the whole verify -> sign -> fee-bump -> submit -> poll pipeline
  // against a transaction whose sequence number the first call had already
  // consumed on-chain, and hung — no log line, ever, because nothing here
  // times out the internal RPC call that pipeline makes (a separate,
  // follow-up fix; see the RPC-timeout wrapper this comment does NOT add).
  //
  // Keyed on the settled transaction's own hash (settlementTxHash), which is
  // pure/synchronous/derivable from the payload alone — before any RPC,
  // channel-account, or spend-policy work starts (see the /settle handler:
  // this is consulted immediately after isParseableTransactionXdr, ahead of
  // the spend-policy reservation, so a duplicate never reserves budget
  // twice either).
  //
  // Value is a Promise, not the eventual result, and REGISTERED
  // synchronously before the pipeline starts (not after it resolves) —
  // that's what makes this safe under concurrency: two requests racing in
  // the same tick both see the map before either has run anything, so the
  // second one finds the first's in-flight Promise and awaits it instead of
  // starting a second pipeline run. Resolving to a rejection is cached too
  // (the whole point is "don't re-run a failed attempt either", since a
  // failure can still have reached sendTransaction and spent sponsor XLM —
  // see rpcStatus's TRY_AGAIN_LATER handling below, unchanged by this).
  //
  // Deliberately IN-MEMORY, per-process, not persisted: a restart losing
  // recent dedup state is fine, because the real backstop against a genuine
  // double-spend is the channel account's own on-chain sequence number, not
  // this cache — this exists to make a caller's duplicate call resolve
  // FAST and CORRECTLY (the same outcome as the first call), not to be the
  // only thing standing between a duplicate and disaster.
  //
  // Bounded TTL, not "forever": a genuinely NEW settle attempt reusing the
  // same signed envelope after the cached entry expires (e.g. a caller that
  // persisted and replayed an old payload) re-runs the full pipeline rather
  // than serving a stale cached result indefinitely — the entry only needs
  // to outlive the window a duplicate click/retry could plausibly land in,
  // which maxTimeoutSeconds (the same value that already bounds a single
  // settle attempt's own poll window, see docs/diagnosis-poll-expiry-race.md)
  // is the natural, already-meaningful ceiling for.
  const settleDedup = new Map<string, { promise: Promise<SettleDedupResult>; expiresAt: number }>();
  const SETTLE_DEDUP_TTL_MS = 10 * 60 * 1000;
  // Fix 2: a body-limit floor for /verify and /settle (well under Fastify's 1 MiB
  // default), sized for real signed settlement XDR with headroom.
  // Audit D4: this service runs behind Render's reverse proxy (render.yaml,
  // type: web), so without trustProxy every request appears to come from the
  // proxy's IP and the per-IP rate limit collapses into a single shared bucket —
  // one noisy client 429s everyone and an IP-rotating attacker is never
  // partitioned.
  //
  // `trustProxy: 1` USED to be set here, and fastify 5.12.x removed `number`
  // from the accepted type at the same time as it changed what a hop count
  // resolves `req.ip` to. Both halves of that change point the same way: a hop
  // COUNT is no longer a reliable way to get the forwarded client.
  //
  // The rate limiter no longer depends on it either way. Its `keyGenerator`
  // below reads the rightmost X-Forwarded-For entry from the header directly,
  // which is the value Render's proxy appended and the one a client cannot
  // forge, so the D4 partitioning property is now owned by that function rather
  // than by Fastify's ip resolution.
  //
  // `trustProxy` stays UNSET (the default, false) rather than being set to
  // `true`. `true` would make `req.ip` the attacker-controlled LEFTMOST entry,
  // which is strictly worse than the shared-bucket bug it would appear to fix:
  // anyone could mint a fresh rate-limit bucket per request. With it unset,
  // `req.ip` is the proxy address, which is only ever used as the fallback when
  // no X-Forwarded-For header is present at all, i.e. a direct connection.
  const app = Fastify({ logger: true, bodyLimit });
  const bazaar = registerBazaar(facilitator, catalog, {
    ...(admin ? { auditStore: admin.store } : {}),
    rotationMarker: { payTo: rotationMarkerPayTo, scheme: "exact", network },
  });

  // Fix 2: security headers (helmet), an explicit CORS policy, and per-IP rate
  // limiting. /health is exempt so the Render health check cannot be throttled.
  // These are AWAITED before any route is defined so rate-limit's onRoute hook
  // attaches to them — a void/deferred register installs the hook too late for
  // synchronously-added routes.
  await app.register(helmet);
  await app.register(cors, { methods: ["GET", "POST"] });
  await app.register(rateLimit, {
    global: true,
    max: hardening.rateMaxPerMinute ?? DEFAULT_RATE_MAX,
    timeWindow: "1 minute",
    // Only /health is fully exempt — unthrottled by design, since Render's
    // own health checker must never be blocked (a throttled health check
    // reads as a dead instance and could trigger a restart loop). /metrics
    // (Tranche 1 deliverable 1.2) deliberately does NOT get the same
    // exemption: allowList is a COMPLETE bypass in @fastify/rate-limit's
    // own implementation (confirmed by reading its source — an allow-listed
    // request returns { isAllowed: true } immediately, with no fallback
    // ceiling of any kind still applying underneath it), so putting
    // /metrics here would mean truly unbounded public access. It has its
    // own real, generous per-route ceiling instead (see the /metrics route
    // itself) — a scraper polling every 15s has 15x headroom before ever
    // being affected, while a real ceiling still exists for anything else
    // that finds the public URL. Nothing on /metrics is secret (confirmed
    // by reading every metric definition in src/metrics.ts — counts,
    // gauges, a duration histogram, never an address or a key), so this is
    // about compute-cost/abuse posture, not confidentiality.
    allowList: (req) => req.url === "/health",
    // D4, second half. This USED to rely on `trustProxy: 1` (see the Fastify()
    // call above, where it is now deliberately unset). fastify 5.12.x changed
    // how a hop COUNT resolves `req.ip`: it began returning the PROXY's address
    // for every request rather than the forwarded client, which silently
    // collapses every client behind Render into ONE rate-limit bucket. That is
    // precisely the D4 failure the test in src/hardening.test.ts exists to
    // prevent, and it produces no error, only a wrong bucket.
    //
    // So the key is derived from the header directly rather than from whatever
    // `req.ip` currently resolves to. RIGHTMOST, not leftmost, and the
    // difference is the whole security property: X-Forwarded-For is
    // client-writable and Render's proxy APPENDS the address it actually
    // observed, so the last entry is the one a client cannot forge. Taking the
    // leftmost would let anyone mint a fresh bucket per request by sending
    // `X-Forwarded-For: <random>`, which is strictly worse than the shared
    // bucket (see the trustProxy comment above).
    //
    // Falls back to `req.ip` when the header is absent, which is the local and
    // direct-connection case.
    keyGenerator: (req) => rateLimitKeyFor(req.headers["x-forwarded-for"], req.ip),
    // vellar_rate_limit_rejections_total (src/metrics.ts) — onExceeded is
    // the correct hook (confirmed against @fastify/rate-limit's own type
    // definitions): it fires exactly when a request is ACTUALLY rejected
    // for exceeding the limit, unlike onExceeding, which fires earlier, as
    // the count approaches the limit but before it's actually tripped —
    // using that one instead would count requests that were still allowed
    // through.
    onExceeded: () => incrementRateLimitRejectionsTotal(),
  });

  // Operator Console. Entirely absent (no cookie plugin, no preHandler hook,
  // no routes) unless `admin` was supplied — see AdminOptions' own doc
  // comment on buildServer's admin parameter for why that matters.
  if (admin) {
    // Registered only when the console itself is — @fastify/cookie parses
    // EVERY request's Cookie header once it is registered, which is wasted
    // work on a deployment that never configured ADMIN_SECRET.
    await app.register(cookie, { secret: admin.cookieSecret ?? admin.adminSecret });
    // preHandler, not onRequest: preHandler runs after body/cookie parsing,
    // which is what makes request.cookies available here at all — checked
    // BEFORE any /admin/* route handler runs, so an unauthenticated request
    // never reaches one, regardless of what that handler does.
    //
    // Scoped by URL PREFIX, not Fastify's own per-route `onRoute` matching:
    // this hook is registered globally and checks req.url itself, which is
    // deliberately the more conservative direction to get wrong — a bug here
    // could only ever gate TOO MANY routes (a non-admin route wrongly 401s,
    // caught immediately by any smoke test) never too few (a new /admin/*
    // route silently unguarded, caught by nothing until an incident). The
    // parameterized test in server.admin.test.ts asserts this boundary is
    // exact in both directions regardless.
    app.addHook("preHandler", async (request, reply) => {
      if (!request.url.startsWith("/admin")) return;
      const cookieHeader = request.cookies[ADMIN_SESSION_COOKIE];
      const unsignedCookie =
        cookieHeader !== undefined ? app.unsignCookie(cookieHeader) : undefined;
      const credentialOk = hasValidAdminCredential(
        admin.adminSecret,
        request.headers["x-admin-token"],
        unsignedCookie?.valid ? unsignedCookie.value : undefined,
      );
      if (!credentialOk) {
        // GET /admin itself is the one route that degrades to a login form
        // instead of a bare 401 — see adminRoutes.ts's own handler for that
        // route, which checks auth a second time deliberately (this hook
        // still runs first and still blocks every OTHER /admin/* route
        // outright; only the HTML page gets a friendlier unauthenticated
        // response instead of a JSON 401).
        if (request.url === "/admin" || request.url.startsWith("/admin?")) return;
        return reply.status(401).send({ error: "unauthorized", detail: "missing or invalid X-Admin-Token" });
      }
    });
    registerAdminRoutes(app, {
      adminSecret: admin.adminSecret,
      killSwitch: admin.killSwitch,
      store: admin.store,
      network,
      catalog,
      pool,
    });
  }

  app.get("/health", async () => ({
    status: "ok",
    service: "vellar-facilitator",
    // Spin-down observability. Render destroys the container after 15 min idle,
    // which wipes the catalog — and gives no outside signal that it happened.
    // A RESET uptimeSeconds between two observations is the ground truth for
    // "it slept or redeployed"; catalogSize is the consequence a developer
    // feels. Together they make the keep-alive verifiable from data instead of
    // from someone reporting an empty listing. Neither leaks anything:
    // catalogSize is already derivable from /discovery/resources.
    uptimeSeconds: Math.round(process.uptime()),
    catalogSize: catalog.size,
    // Boot-time re-proof probes still in flight. ALWAYS present, zero included:
    // after a restart a latched entry serves proven-unconfirmed until its probe
    // resolves, and a reader who sees the gray badge needs to distinguish "a
    // probe is running, check back shortly" (n > 0) from "nothing is coming,
    // this is the settled state" (0) without reading source.
    reverifyPending: catalog.reverifyPending,
    // Non-zero means those sellers advertise an address the facilitator cannot
    // fetch, so their entries are permanently unverified — distinct from "not
    // verified yet", which every entry reads as while VERIFICATION_API_URL is
    // unset. Omitted at zero so a healthy catalog stays quiet.
    ...(catalog.unverifiableCount > 0 ? { unverifiableEntries: catalog.unverifiableCount } : {}),
    // Which build is actually serving. Railway injects RAILWAY_GIT_COMMIT_SHA;
    // Render (kept for anyone self-hosting there) injects RENDER_GIT_COMMIT.
    // Without this the only way to answer "is the deploy current?" is to
    // fingerprint behaviour — probing for security headers or an error-message
    // shape — which is archaeology, only works when a release happens to change
    // something externally visible, and let a stale build go unnoticed twice.
    // Now it is a string comparison against `git rev-parse --short HEAD`.
    // Omitted rather than faked when unset, so local runs do not claim a build.
    ...((process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.RENDER_GIT_COMMIT)
      ? { commit: (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.RENDER_GIT_COMMIT)!.slice(0, 7) }
      : {}),
    // F3: surfaced so an operator sees a frozen catalog rather than wondering
    // why discovery stopped growing. Settlement is unaffected while frozen.
    ...(catalog.catalogFrozen ? { catalogFrozen: catalog.catalogFrozen } : {}),
    // Channel-account pool (docs/channel-pool-design.md §2/§5) — `total`
    // should always read exactly 50 on a correctly provisioned instance
    // (config.ts's own exact-count validation at boot is what actually
    // enforces that; this field is a live confirmation of it, not a second
    // enforcement point). `available` dropping to 0 for any sustained
    // period is the signal that matters most here: it means /settle is
    // now refusing new requests with pool_exhausted (§4) rather than
    // merely running slow.
    //
    // `pool` is required on BuiltFacilitator (Step 3) and so should never
    // actually be falsy here — but checked defensively anyway, same
    // "never assume, verify" posture as unverifiableCount/catalogFrozen
    // above, and so a test or future caller that somehow builds this
    // server without a real pool gets a missing field, not a crash.
    ...(pool
      ? (() => {
          const s = pool.status();
          return { channelPool: { ...s, total: s.available + s.inUse + s.disabled } };
        })()
      : {}),
  }));

  // Tranche 1 deliverable 1.2 (scf-form-response.md: "metrics + structured
  // logging, 10+ named metrics") — Prometheus text-format scrape endpoint,
  // src/metrics.ts owns the registry and all 11 metric definitions; this
  // route only sets the gauges that reflect CURRENT state (mirroring
  // /health's own catalog.size/catalog.reverifyPending/pool.status() reads
  // immediately above) and renders the registry.
  //
  // Gauges are set here, at scrape time, not on every underlying event —
  // same reasoning as /health's own channelPool field: a gauge should
  // always reflect "what is true right now", and setting it only when
  // scraped (rather than, say, on every catalog mutation) means it can
  // never go stale between scrapes the way an incrementally-maintained
  // gauge could if an update were ever missed.
  //
  // RATE LIMIT, deliberately NOT the same treatment as /health: /health is
  // fully allow-listed (unthrottled) because Render's own health checker
  // must never be blocked. /metrics is a public, unauthenticated endpoint
  // by necessity (Grafana Cloud's scraper needs to reach it with no
  // credentials) — but "public" and "unthrottled" are different questions,
  // and allow-listing it would have meant genuinely unbounded access, since
  // @fastify/rate-limit's allowList is a complete bypass with no fallback
  // ceiling underneath it (confirmed by reading its source). This route
  // gets its own real per-route ceiling instead: 60 req/min is 15x the ~4
  // req/min a 15s-interval scraper actually generates, so the intended
  // scraper is never affected, while the endpoint is not literally
  // unlimited to anything else that finds the URL. Not because the content
  // is sensitive (it isn't — confirmed by reading every metric definition
  // in src/metrics.ts: counts, gauges, a duration histogram, never an
  // address or a key) but because unbounded public compute is its own
  // exposure regardless of what the response contains.
  app.get(
    "/metrics",
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (_request, reply) => {
      setPoolGauges(pool.status());
      setCatalogSize(catalog.size);
      setUptimeSeconds(process.uptime());
      setReverifyPending(catalog.reverifyPending);
      reply.header("content-type", metricsRegistry.contentType);
      return metricsRegistry.metrics();
    },
  );

  /**
   * GET /supported — the x402 surface, plus `catalogAssets`.
   *
   * `catalogAssets` is an ADDITIVE Vellar field, not an x402 one: the spec's
   * `kinds`/`extensions`/`signers` are passed through from
   * facilitator.getSupported() untouched, so a canonical client reading only
   * the spec fields sees exactly what it saw before.
   *
   * It answers "which assets can I actually pay with here?" — which the spec
   * fields do not, because a scheme/network pair says nothing about the tokens
   * sellers have chosen. Derived from the live catalog on every request, never
   * configured and never cached, so an asset that arrives via a real settlement
   * shows up with no deploy and no allowlist edit. That is the point: the
   * facilitator is asset-agnostic (docs/security-audit.md:92), so this reports
   * what sellers are doing rather than what an operator has permitted.
   *
   * BOTH network keys are ALWAYS present, even when empty. A caller must be
   * able to read `catalogAssets["stellar:testnet"]` and get an array rather
   * than `undefined`, and an empty array is the honest answer for "no listing
   * in this catalog accepts anything on that network yet". `assetsByNetwork()`
   * reports only networks it actually saw, so the two guaranteed keys are
   * seeded here and any other network the catalog happens to hold is merged on
   * top rather than dropped.
   */
  app.get("/supported", async () => {
    const catalogAssets: Record<string, string[]> = {
      "stellar:testnet": [],
      "stellar:pubnet": [],
      ...catalog.assetsByNetwork(),
    };
    const base = facilitator.getSupported();
    if (!gateway) return { ...base, catalogAssets };
    try {
      return { ...mergeSupported(base, await gateway.getSupported()), catalogAssets };
    } catch (err) {
      // Gateway being unreachable must never take down the Stellar surface.
      app.log.warn({ err }, "[gateway] getSupported failed; serving Stellar kinds only");
      return { ...base, catalogAssets };
    }
  });

  app.post<{ Body: FacilitatorRequestBody }>("/verify", async (request, reply) => {
    // Tranche 1 deliverable 1.2 telemetry (src/metrics.ts). Explicit calls
    // at each return, NOT try/finally: unlike /settle, this handler has
    // exactly 3 exit points, no try/catch of its own, no async side effects
    // beyond the one facilitator.verify() call, and every path's outcome is
    // already known at the point of its own return statement — wrapping it
    // would add a layer of indirection this handler's actual shape doesn't
    // need. (Contrast with /settle's ~10 return points across nested
    // try/catch/finally blocks and bond-registration branches, where
    // try/finally is what keeps every path covered without having to
    // enumerate them all by hand.)
    const { paymentPayload, paymentRequirements } = request.body ?? {};
    if (!paymentPayload || !paymentRequirements) {
      incrementVerifyTotal("failure");
      return reply.status(400).send(
        verifyError("invalid_body", {
          error: "invalid_body",
          detail: "paymentPayload and paymentRequirements are required",
        }),
      );
    }
    // Circle Gateway batch payments are not Stellar transactions: route them to
    // Gateway before the Stellar-XDR shape check below would reject them.
    if (gateway?.handles(paymentRequirements)) {
      try {
        const result = await gateway.verify(paymentPayload, paymentRequirements);
        incrementVerifyTotal(result.isValid === true ? "success" : "failure");
        return result;
      } catch (err) {
        request.log.error({ err }, "[gateway] verify failed");
        incrementVerifyTotal("failure");
        const reason = err instanceof GatewayTimeoutError ? "gateway_timeout" : "gateway_unavailable";
        return reply.status(502).send(verifyError(reason, { network: paymentRequirements.network }));
      }
    }
    // Fix 2: shed obviously-malformed payloads at the route, before spending an
    // RPC simulation. /verify is the free amplification path (an invalid payload
    // still costs one simulation upstream), so reject anything whose transaction
    // isn't parseable XDR without a network round-trip.
    if (!isParseableTransactionXdr(paymentPayload)) {
      incrementVerifyTotal("failure");
      return reply.status(400).send(
        verifyError("invalid_payload", {
          error: "invalid_payload",
          detail: "payload.transaction is not a parseable transaction envelope",
        }),
      );
    }
    const result = await withSkewRetry(
      () => facilitator.verify(paymentPayload, paymentRequirements),
      (r) => (r as { invalidReason?: string }).invalidReason,
      (m) => request.log.warn(m),
    );
    incrementVerifyTotal((result as { isValid?: boolean }).isValid === true ? "success" : "failure");
    return result;
  });

  /**
   * The full /settle pipeline for ONE fresh attempt, from the balance guard
   * through bond registration — everything that used to run inline in the
   * route handler below, extracted unchanged except for HOW it reports its
   * outcome: `reply.status().send()` mid-function became a returned
   * SettleDedupResult, because this function's return value is now also
   * what the dedup cache stores and replays for a colliding duplicate call.
   * Every early-return path, comment, and piece of reasoning below is the
   * same as before this extraction — only the "how do we hand this back"
   * mechanism changed.
   *
   * Telemetry (vellar_settle_duration_seconds / vellar_settle_total) is
   * recorded HERE, once per actual pipeline run, not once per HTTP request —
   * a duplicate call served from the dedup cache did no new work and must
   * not be double-counted as a second real settle attempt.
   */
  /**
   * Thin wrapper around the real pipeline (renamed to runSettlePipelineInner
   * immediately below) that adds exactly ONE thing: an awaited audit-log
   * write covering every actual pipeline run, success or failure, logged
   * from this single call site rather than scattered across the inner
   * function's ~10 return points.
   *
   * Why a wrapper and not an edit to the inner function's own return
   * statements: this pipeline is safety- and money-adjacent, extensively
   * commented, and every existing return/throw path is already correct and
   * tested. Rewriting each one to also populate a captured variable would be
   * a large, git-blame-obscuring diff through code with an explicit "read in
   * full before touching it" instruction attached. Wrapping the call instead
   * touches nothing inside the inner function at all — this function reads
   * whatever the inner one already returns or throws and derives the audit
   * event from THAT, the same "read the outcome, don't ask each branch to
   * self-report" principle server.ts already uses for the
   * extension-responses header (see catalogOutcome's own comment: "never
   * from a hand-maintained list of which branches count").
   *
   * AWAITED before resolving/rejecting to the caller — settlement outcomes
   * are the one audit category durability was chosen over latency for (see
   * admin.ts's header comment) — but the audit write's OWN failure is
   * swallowed (logAuditEvent never throws): a slow or broken audit log must
   * never turn a real settlement's response into a 500.
   *
   * Skipped entirely when the console is disabled (admin undefined) — zero
   * added latency on a deployment that never configured ADMIN_SECRET.
   */
  async function runSettlePipeline(
    request: FastifyRequest<{ Body: FacilitatorRequestBody }>,
    paymentPayload: PaymentPayload | undefined,
    paymentRequirements: PaymentRequirements | undefined,
  ): Promise<SettleDedupResult> {
    let outcome: SettleDedupResult;
    try {
      outcome = await runSettlePipelineInner(request, paymentPayload, paymentRequirements);
    } catch (err) {
      if (admin) {
        await logAuditEvent(
          admin.store,
          { action: "settlement_failure", detail: { reason: err instanceof Error ? err.message : String(err) } },
          request.log,
        );
      }
      throw err;
    }
    if (admin) {
      if (outcome.statusCode === 200 && (outcome.body as { success?: boolean })?.success === true) {
        const body = outcome.body as { transaction?: string; payer?: string; amount?: string };
        await logAuditEvent(
          admin.store,
          {
            action: "settlement_success",
            detail: {
              hash: body.transaction,
              payTo: paymentRequirements?.payTo,
              payer: body.payer,
              network,
            },
            amountStroops: body.amount !== undefined ? Number(body.amount) : undefined,
          },
          request.log,
        );
      } else {
        // Covers every non-2xx-success outcome: the 400 validation returns,
        // every 503 refusal (kill switch, balance, policy, pool exhaustion,
        // bond registration), and the 200-with-rpcStatus-failure branch
        // (result.success === false, still HTTP 200 per x402 conformance —
        // see settleError's own doc comment on why a REFUSAL is not the same
        // HTTP-layer thing as an error). All are settlement_failure from an
        // audit-log point of view: money did not move.
        const body = outcome.body as { errorReason?: string; reason?: string; error?: string };
        await logAuditEvent(
          admin.store,
          {
            action: "settlement_failure",
            detail: { reason: body.errorReason ?? body.reason ?? body.error ?? `http_${outcome.statusCode}` },
          },
          request.log,
        );
      }
    }
    return outcome;
  }

  async function runSettlePipelineInner(
    request: FastifyRequest<{ Body: FacilitatorRequestBody }>,
    paymentPayload: PaymentPayload | undefined,
    paymentRequirements: PaymentRequirements | undefined,
  ): Promise<SettleDedupResult> {
    const startTime = performance.now();
    let outcome: "success" | "failure" = "failure";
    let errorReason: "txBadSeq" | "TRY_AGAIN_LATER" | "pool_exhausted" | "other" | undefined;
    try {
      // These two checks used to run in the route handler BEFORE this
      // function existed, ahead of dedup — moved in here, still ahead of
      // everything else in the pipeline, so vellar_settle_duration_seconds /
      // vellar_settle_total keep covering them (asserted directly in
      // src/server.metrics.test.ts: "the duration histogram is observed on
      // /settle even on the early-return 400 path"). Neither is dedup-eligible
      // anyway — the route handler only calls this function for these two
      // cases when settlementTxHash() had nothing to key on, so there was
      // never a cache to consult or populate for them.
      if (!paymentPayload || !paymentRequirements) {
        return {
          statusCode: 400,
          headers: {},
          body: settleError(network, "invalid_body", {
            error: "invalid_body",
            detail: "paymentPayload and paymentRequirements are required",
          }),
        };
      }
      // Re-audit: shed unsubmittable payloads BEFORE reserving spend budget,
      // symmetric with /verify. Junk costs the sponsor no XLM, so it must not be
      // able to consume the global ceiling and refuse real settlement.
      if (!isParseableTransactionXdr(paymentPayload)) {
        return {
          statusCode: 400,
          headers: {},
          body: settleError(network, "invalid_payload", {
            error: "invalid_payload",
            detail: "payload.transaction is not a parseable transaction envelope",
          }),
        };
      }
      // Operator Console kill switch — checked BEFORE the balance guard and
      // spend policy (same "junk/paused costs no budget" ordering as the
      // parse check just above), synchronous and in-memory (see admin.ts's
      // KillSwitch doc comment for why this is never a Turso read on this
      // path). Absent entirely when the console is disabled (no ADMIN_SECRET
      // configured) — /settle behaves exactly as it did before this existed.
      if (admin?.killSwitch.get().enabled) {
        const reason = admin.killSwitch.get().reason ?? "paused by operator";
        request.log.warn({ reason }, "[admin] settle refused: kill switch is enabled");
        return {
          statusCode: 503,
          headers: {},
          body: { error: "service_paused", reason },
        };
      }
      // Fix 3: refuse settle when the sponsor is below the hard balance floor —
      // fees would fail on-chain anyway. Discovery is unaffected. A failed/absent
      // balance check leaves settle allowed (fail open).
      if (balanceGuard && !balanceGuard.settleAllowed()) {
        request.log.error({ balanceStatus: balanceGuard.status() }, "[balance] settle refused: sponsor below hard floor");
        return {
          statusCode: 503,
          headers: {},
          body: settleError(network, "sponsor_balance_low", {
            error: "settlement_refused",
            reason: "sponsor_balance_low",
          }),
        };
      }
      // Canonical resource URL — hoisted above the spend-policy block so bond
      // registration (below) can reuse the same derivation rather than recomputing
      // it independently, which is exactly how a resource-key canonicalization bug
      // gets a second, silently-drifting copy. Cheap and pure (URL parsing only),
      // so computing it unconditionally costs nothing when neither consumer needs it.
      const rawResourceUrl =
        (paymentPayload as unknown as { resource?: { url?: string } }).resource?.url ?? "";
      const resourceUrl = BazaarCatalog.canonicalResourceKey(rawResourceUrl);
      // Fix 1: consult the spend policy before spending sponsor XLM. On pubnet a
      // tripped per-payTo rate limit or global spend ceiling refuses with 503; on
      // testnet it logs what would have tripped and proceeds (fail-open).
      //
      // Audit D3: run the policy UNCONDITIONALLY — never gate it on payTo being
      // truthy, or a client sending an empty payTo would skip the global spend
      // ceiling (the fail-closed backstop), not just the per-payTo limit. A missing
      // payTo maps to a single shared bucket so it can't get free settles.
      let reservation: number | undefined;
      if (policy) {
        const payToKey = policyBucketKey(paymentRequirements.payTo);
        // F12: budget against the DURABLE ownership binding, not verifiedOwner —
        // verifiedOwner is not persisted and resets on restart, so keying on it
        // would drop every merchant into the shared unbound pool after a reboot.
        // G-3: canonicalize to the catalog's own key (`origin + pathname`). The
        // payload carries the RAW url, so without this a merchant on
        // `/quote?symbol=AAPL` reads as unbound on every settle and lands in the
        // shared unbound pool — and the per-URL budget could be multiplied by
        // simply varying the query string.
        const verdict = policy.checkSettle({
          resourceUrl,
          payTo: payToKey,
          bound: rawResourceUrl !== "" && catalog.isBound(resourceUrl, payToKey),
        });
        reservation = verdict.reservation;
        if (!verdict.allowed) {
          request.log.warn(
            { payTo: payToKey, reason: verdict.reason },
            "[policy] settle refused",
          );
          return {
            statusCode: 503,
            headers: {},
            body: settleError(network, verdict.reason ?? "spend_policy", {
              error: "settlement_refused",
              reason: verdict.reason,
            }),
          };
        }
        if (verdict.wouldReject) {
          request.log.warn(
            { payTo: payToKey, wouldReject: verdict.wouldReject },
            "[policy] settle would be refused on pubnet",
          );
        }
      }
      // Channel-account pool (docs/channel-pool-design.md). selectSigner is
      // called SYNCHRONOUSLY INSIDE facilitator.settle() itself
      // (@x402/stellar's own scheme.ts) — there is no separate "acquire, then
      // call settle" step to do here; acquisition IS part of the settle()
      // call. (REAL BUG FOUND AND FIXED, discovered under this design's own
      // load test: an earlier version of this file called pool.acquire()
      // itself, a second time, before this block — meaning every /settle
      // call consumed TWO pool slots instead of one, silently halving real
      // capacity. See src/facilitator.ts's own withChannelAcquisitionCapture
      // doc comment for the full account.)
      //
      // withSkewRetry still wraps the WHOLE settle() call (unchanged from
      // before this pool existed) — a ledger-skew retry re-runs settle()
      // against the same already-built transaction, so if a retry happens it
      // calls selectSigner again and acquires again; this is intentional and
      // fine, since only one channel account is ever held per ATTEMPT, and
      // withChannelAcquisitionCapture's scope covers all attempts inside one
      // withSkewRetry call, always ending with acquiredAddress reflecting
      // whichever attempt actually settled.
      let result;
      let rpcStatus;
      let submittedFee: { hash: string; stroops: number } | undefined;
      let acquiredAddress: string | undefined;
      let catalogOutcome: CatalogOutcome | undefined;
      try {
        // The capture slot must wrap the settle call itself: the RPC response we
        // want is produced deep inside @x402/stellar, which discards it before
        // returning. See src/rpcstatus.ts. Channel-acquisition capture wraps the
        // exact same call for the same reason — see src/facilitator.ts's own
        // withChannelAcquisitionCapture doc comment. withCatalogOutcomeCapture
        // (RFP gap #2, EXTENSION-RESPONSES) is innermost, wrapping
        // facilitator.settle(...) directly, for the same reason as the other
        // two: the bazaar `onAfterSettle` hook that records the outcome runs
        // INSIDE that call (@x402/core awaits every afterSettle hook before
        // settle() returns), so this is the only place its result can be seen.
        const captured = await withSkewRetry(
          () =>
            withChannelAcquisitionCapture(() =>
              withRpcStatusCapture(() =>
                withCatalogOutcomeCapture(() => facilitator.settle(paymentPayload, paymentRequirements)),
              ),
            ),
          (c) => (c.value.value.value as { errorReason?: string }).errorReason,
          (m) => request.log.warn(m),
        );
        acquiredAddress = captured.acquiredAddress;
        if (captured.poolExhausted) {
          // Same shape/status as sponsor_balance_low above: a real, structured,
          // retryable refusal — never an unhandled exception, and never the
          // vendored library's own generic unexpected_settle_error either.
          // retryable: true matches this pool's own locked design decision
          // (docs/channel-pool-design.md §4) — nothing was spent, nothing
          // about this request was invalid, the pool was simply, transiently,
          // fully checked out.
          errorReason = "pool_exhausted";
          request.log.warn({ status: pool.status() }, "[channel-pool] settle refused: pool exhausted");
          return {
            statusCode: 503,
            headers: {},
            body: settleError(network, "pool_exhausted", {
              error: "settlement_refused",
              reason: "pool_exhausted",
              retryable: true,
            }),
          };
        }
        result = captured.value.value.value;
        rpcStatus = captured.value.rpcStatus;
        submittedFee = captured.value.submittedFee;
        catalogOutcome = captured.value.value.catalogOutcome;
      } catch (err) {
        policy?.refundUnspent(reservation);
        throw err;
      } finally {
        // ALWAYS released — success, failure, or throw — but ONLY if
        // something was actually acquired (undefined when selectSigner was
        // never reached at all, e.g. verification failed first inside
        // settle() before signer selection). release() is also idempotent on
        // an already-available address, so this is defensive-but-harmless
        // even in edge cases this reasoning didn't anticipate. A channel
        // account that is genuinely acquired but never released silently
        // shrinks the pool below its configured size, the exact failure mode
        // docs/channel-pool-design.md §2's exact-count sizing exists to
        // prevent.
        if (acquiredAddress !== undefined) pool.release(acquiredAddress);
      }
      const headers: Record<string, string> = {};
      // RFP gap #2 — EXTENSION-RESPONSES. Set the header from whatever
      // catalogOutcome actually holds, never from a hand-maintained list of
      // "which branches count" — drift between such a list and the real
      // control flow is exactly the bug class this codebase's own history
      // (G-3/G-11, docs/closing-state.md) keeps finding. catalogOutcome is
      // ONLY ever defined when the bazaar onAfterSettle hook actually ran,
      // which @x402/core only does on result.success === true (its own
      // settle() — see facilitator/index.mjs — runs afterSettleHooks
      // unconditionally on the success branch, never on failure or throw).
      // So this is naturally a no-op on every early-exit path above
      // (pool_exhausted 503, sponsor_balance_low, spend_policy),
      // and on the rpcStatus-submission-failure return just below, without
      // needing to special-case any of them here.
      if (catalogOutcome) {
        headers["extension-responses"] = buildExtensionResponsesHeader(catalogOutcome);
      }
      // Release the reservation when the settlement never reached the chain.
      // @x402/stellar returns an empty `transaction` when it failed before
      // submission (verification/signing/send), meaning ZERO sponsor XLM was spent.
      // A non-empty hash means it was submitted and fees were charged, even if the
      // transaction then failed, so that reservation correctly stands.
      //
      // This also covers txBadSeq and an exhausted TRY_AGAIN_LATER retry: both
      // arrive with an empty `transaction` (the library's own
      // `status !== "PENDING"` check sets it to "" before ever assigning a
      // hash — src/rpcstatus.ts's Item 4 fix already resolved the ambiguous
      // "did it actually land" case INLINE, during the retry loop, so a
      // TRY_AGAIN_LATER that survives to here is confirmed never-forwarded,
      // not merely assumed to be).
      if (policy && result.success === false && !result.transaction) {
        policy.refundUnspent(reservation);
      }
      // G-10 — a transaction that WAS submitted (success, or a post-submission
      // ledger failure — either way a real fee was charged) gets its
      // reservation corrected down from the flat estimate to the REAL
      // submitted fee immediately (awaited: this is exactly the
      // submit-to-reconcile gap the durability requirement is about), then
      // reconciled to the real fee_charged in the background once
      // getTransaction confirms the outcome (fire-and-forget: the buyer
      // already has their answer, and the spend ledger catching up a few
      // hundred ms later costs nothing a buyer can observe — same
      // fire-and-forget discipline as bazaar.ts's tryDisplace/reverify).
      if (policy && result.transaction && submittedFee) {
        await policy.adjustReservation(reservation, submittedFee.stroops);
        void reconcileSpendReservation({
          policy,
          reservation,
          hash: submittedFee.hash,
          // Approximately "now" is correct here: this reservation was
          // created moments ago, in THIS same request, not reloaded from a
          // restart — the age-based unreconcilable check inside
          // reconcileSpendReservation only matters for the boot-time reload
          // path, where the real original `at` is what SpendPolicy.boot()
          // re-seeds from storage.
          reservedAt: Date.now(),
          rpcServer: facilitatorRpcServer,
          log: (msg) => request.log.warn(msg),
        });
      }
      // Surface what the RPC actually said. Without this a caller sees
      // `settle_exact_stellar_transaction_submission_failed` and cannot tell
      // TRY_AGAIN_LATER (retry — nothing reached a ledger) from ERROR/txBadSeq
      // (do not retry, the payload is stale). Additive: the x402-required fields
      // are untouched.
      if (result.success === false && rpcStatus) {
        // vellar_settle_errors_total (src/metrics.ts) classification — the
        // ONLY two places these two specific reasons ever originate, per the
        // real rpcStatus shape (src/rpcstatus.ts's CapturedRpcStatus):
        // rpcStatus.errorCode carries "txBadSeq" when the RPC's own
        // errorResult XDR decodes to that name; rpcStatus.status carries
        // "TRY_AGAIN_LATER" when the RPC declined to forward the transaction
        // at all (no errorResult in that case). Anything else reaching this
        // branch is a real rpcStatus the caller should still see, just not
        // one of these two named metric reasons — falls through to "other".
        errorReason =
          rpcStatus.errorCode === "txBadSeq"
            ? "txBadSeq"
            : rpcStatus.status === "TRY_AGAIN_LATER"
              ? "TRY_AGAIN_LATER"
              : "other";
        request.log.warn({ rpcStatus }, "[settle] submission refused by the RPC");
        return { statusCode: 200, headers, body: { ...result, rpcStatus } };
      }
      // Bond registration — synchronous, awaited, BEFORE /settle reports success.
      // docs/proposal-provider-bond.md, Section 6: this is the one call that gives a
      // payer standing to dispute a bond, so a settlement that succeeds without it
      // is a settlement no buyer can ever get recourse for — exactly the gap this
      // whole system exists to close. Only reached when bondEscrow is configured
      // (both-or-neither with the admin key, enforced in config.ts) and the
      // settlement itself actually succeeded — nothing to register standing
      // against for a failed settle.
      if (bondEscrow && result.success === true) {
        try {
          const seller = BazaarCatalog.canonicalPayTo(paymentRequirements.payTo);
          // Both of these SHOULD be impossible on a successful settlement — a real
          // payment cannot have settled without a real payer and a real payTo — but
          // "should be impossible" is exactly the case this system's own posture
          // (name it, don't hide it) says to handle explicitly rather than assume.
          if (!seller || !result.payer) {
            request.log.error(
              { transaction: result.transaction, payer: result.payer, payTo: paymentRequirements.payTo },
              "[bond] settlement succeeded but is missing a payer or seller address — cannot register",
            );
            return {
              statusCode: 503,
              headers,
              body: settleError(network, "bond_registration_unavailable", {
                error: "bond_registration_failed",
                reason: "missing_payer_or_seller",
                // The real settlement outcome, not hidden behind the 503 — money
                // moved even though this response reports failure.
                transaction: result.transaction,
              }),
            };
          }
          const registration = await registerSettlement(bondEscrow, {
            // A Stellar transaction hash is already exactly 32 bytes and already
            // unique per settlement — a ready-made payment_id, per bond.ts's own
            // doc-comment on the field.
            paymentId: result.transaction,
            // Not run through canonicalPayTo, unlike seller below: SDK-derived from parsed
            // transaction XDR, not a merchant-typed string, so it shouldn't carry the
            // whitespace/casing exposure that canonicalization exists for. If that
            // assumption ever breaks, bond.ts's own address validation throws -> 503, a
            // loud failure, not a silent wrong-value bug.
            payer: result.payer,
            seller,
            resourceKey: resourceUrl,
            amount: result.amount ?? paymentRequirements.amount,
          });

          if (registration.outcome === "infrastructure_error") {
            request.log.error(
              { transaction: result.transaction, detail: registration.detail },
              "[bond] registration failed (infrastructure) — refusing to report settle success without it",
            );
            return {
              statusCode: 503,
              headers,
              body: settleError(network, "bond_registration_unavailable", {
                error: "bond_registration_failed",
                reason: registration.detail,
                transaction: result.transaction,
              }),
            };
          }
          if (registration.outcome === "rejected") {
            if (registration.contractErrorCode === 3 /* SettlementAlreadyRegistered */) {
              // Unexpected, but not fatal: dispute standing already exists for this
              // paymentId (a prior registration attempt must have succeeded even
              // though this request didn't observe it — e.g. a retried settle, or a
              // submission that landed after we'd already stopped waiting on a prior
              // attempt). The outcome this call cares about — standing exists — is
              // already true. Logged loudly because it is still worth an operator's
              // attention, not because the settle needs to fail over it.
              request.log.warn(
                { transaction: result.transaction },
                "[bond] SettlementAlreadyRegistered — standing already exists for this paymentId, letting settle succeed",
              );
            } else {
              request.log.error(
                { transaction: result.transaction, detail: registration.detail, code: registration.contractErrorCode },
                "[bond] registration rejected by the contract — unexpected, refusing to report settle success",
              );
              return {
                statusCode: 500,
                headers,
                body: settleError(network, "bond_registration_rejected", {
                  error: "bond_registration_failed",
                  reason: registration.detail,
                  contractErrorCode: registration.contractErrorCode,
                  transaction: result.transaction,
                }),
              };
            }
          }
        } catch (err) {
          // Anything thrown here (including bond.ts's own caller-bug validation,
          // which should be unreachable given the guards above, but "should be
          // unreachable" is not a substitute for handling it) is treated the same
          // as an infrastructure failure: fail loud, never let it crash the
          // request uncaught, never silently report success without registration.
          request.log.error(
            { transaction: result.transaction, err: err instanceof Error ? err.message : err },
            "[bond] registration threw — refusing to report settle success without it",
          );
          return {
            statusCode: 503,
            headers,
            body: settleError(network, "bond_registration_unavailable", {
              error: "bond_registration_failed",
              reason: err instanceof Error ? err.message : String(err),
              transaction: result.transaction,
            }),
          };
        }
      }
      // The one genuine success path — reached only when result.success ===
      // true survived every intermediate guard above, including bond
      // registration (every bond-registration failure branch returns
      // early with its own response before control ever reaches here).
      outcome = "success";
      return { statusCode: 200, headers, body: result };
    } finally {
      const durationSeconds = (performance.now() - startTime) / 1000;
      observeSettleDurationSeconds(durationSeconds);
      incrementSettleTotal(outcome);
      if (outcome === "failure") {
        incrementSettleErrorsTotal(errorReason ?? "other");
      }
    }
  }

  app.post<{ Body: FacilitatorRequestBody }>("/settle", async (request, reply) => {
    const { paymentPayload, paymentRequirements } = request.body ?? {};
    // Circle Gateway batch payments settle through Gateway, not the Stellar
    // pipeline, and are not dedup-keyed by a Stellar transaction hash. Gateway's
    // settle() is itself the idempotent, guaranteed-settlement call.
    if (paymentPayload && paymentRequirements && gateway?.handles(paymentRequirements)) {
      // The operator kill switch is the one Stellar-pipeline gate that must
      // also stop Gateway: "paused by operator" has to mean no settlements via
      // this service, whichever rail they take. Same synchronous in-memory
      // read, same 503 body as runSettlePipelineInner, checked BEFORE any call
      // to Circle so a paused service never forwards a payment.
      if (admin?.killSwitch.get().enabled) {
        const reason = admin.killSwitch.get().reason ?? "paused by operator";
        request.log.warn({ reason }, "[admin] gateway settle refused: kill switch is enabled");
        return reply.status(503).send({ error: "service_paused", reason });
      }
      const gatewayStart = performance.now();
      let gatewayOutcome: "success" | "failure" = "failure";
      try {
        // Catalog-on-settle, same as the Stellar path: a Gateway payment that
        // Circle accepted lists the resource in the Bazaar through the SAME
        // function the Stellar after-settle hook runs (ownership binding,
        // routability, G-2 displacement, audit log all included). Only a
        // successful settle is cataloged, and cataloging never fails the settle.
        const { value: result, catalogOutcome } = await withCatalogOutcomeCapture(async () => {
          const settled = await gateway.settle(paymentPayload, paymentRequirements);
          if (settled.success === true) {
            await bazaar.catalogSettlement({
              paymentPayload: paymentPayload as PaymentPayload,
              requirements: paymentRequirements as PaymentRequirements,
              result: settled as SettleResponse,
            });
          }
          return settled;
        });
        gatewayOutcome = result.success === true ? "success" : "failure";
        if (result.success !== true) incrementSettleErrorsTotal("other");
        if (catalogOutcome) {
          reply.header("extension-responses", buildExtensionResponsesHeader(catalogOutcome));
        }
        return result;
      } catch (err) {
        request.log.error({ err }, "[gateway] settle failed");
        incrementSettleErrorsTotal("other");
        // A timeout leaves the outcome UNKNOWN (see GatewayTimeoutError): the
        // caller retries the same payload and Gateway rejects a replay.
        const reason = err instanceof GatewayTimeoutError ? "gateway_timeout" : "gateway_unavailable";
        return reply.status(502).send(settleError(paymentRequirements.network, reason));
      } finally {
        incrementSettleTotal(gatewayOutcome);
        observeSettleDurationSeconds((performance.now() - gatewayStart) / 1000);
      }
    }
    // Idempotency guard (2026-09-19 incident — see settleDedup's own doc
    // comment above for the full account). txHash is undefined both for a
    // missing/malformed body (nothing to hash) and for the pathological case
    // of an envelope that fails to parse under the REAL network passphrase —
    // either way this degrades to "run the pipeline, skip dedup" rather than
    // trying to special-case it here; runSettlePipeline's own first two
    // checks (invalid_body / invalid_payload) handle a bad payload correctly
    // either way, dedup or not.
    const txHash =
      paymentPayload !== undefined ? settlementTxHash(paymentPayload, network as Network) : undefined;
    const now = Date.now();
    let dedupResultPromise: Promise<SettleDedupResult>;
    if (txHash !== undefined) {
      const existing = settleDedup.get(txHash);
      if (existing && existing.expiresAt > now) {
        request.log.warn(
          { txHash },
          "[settle] duplicate call for an in-flight or recently-settled transaction — awaiting the existing result instead of re-running the pipeline",
        );
        dedupResultPromise = existing.promise;
      } else {
        // Registered SYNCHRONOUSLY, before the pipeline starts — see the
        // settleDedup doc comment on why that ordering is what makes this
        // safe under two requests racing in the same tick.
        const promise = runSettlePipeline(request, paymentPayload, paymentRequirements);
        settleDedup.set(txHash, { promise, expiresAt: now + SETTLE_DEDUP_TTL_MS });
        dedupResultPromise = promise;
      }
    } else {
      dedupResultPromise = runSettlePipeline(request, paymentPayload, paymentRequirements);
    }
    const dedupResult = await dedupResultPromise;
    for (const [key, value] of Object.entries(dedupResult.headers)) {
      reply.header(key, value);
    }
    return reply.status(dedupResult.statusCode).send(dedupResult.body);
  });

  /**
   * verified_only asks a question only a deployment with a verdict source can
   * answer. Without one, every verdict is the constant "unknown", so the filter
   * can never match — and the old behaviour, a silent `items: []`, was a
   * correct-LOOKING answer to a question the system could not answer. A caller
   * read it as "nothing here is verified" when the truth was "this deployment
   * cannot tell". Refused loudly instead, naming the field that does work.
   *
   * Also covers the no-trust-layer case, which was quietly WORSE: with no
   * resolver at all, verified_only was ignored entirely and the caller who
   * asked for verified-only entries got every entry, unfiltered.
   */
  const verifiedOnlyRefusal = () => ({
    error: "verified_only_unavailable",
    reason: "no_verdict_source_configured",
    detail:
      "This deployment has no verification API configured, so every verification " +
      "verdict is \"unknown\" and a verified_only filter can never match anything. " +
      "An empty list here would describe the deployment, not the resources. " +
      "For a per-resource trust signal that does work, read trust.ownerVerified.",
  });
  const verifiedOnlyUnanswerable = () => !trust || !trust.hasVerdictSource;

  app.get<{ Querystring: ListQuery }>("/discovery/resources", async (request, reply) => {
    const q = request.query;
    if (q.verified_only === "true" && verifiedOnlyUnanswerable()) {
      return reply.status(400).send(verifiedOnlyRefusal());
    }
    // Validated BEFORE the catalog is touched, so a malformed value is answered
    // with a 400 rather than silently behaving like "no filter" — which would
    // return every listing to a caller who asked for one asset.
    const assetFilter = parseAssetFilter(q.asset);
    if (!assetFilter.ok) {
      return reply.status(400).send({
        error: "invalid_asset",
        detail:
          "asset parameter must be a non-empty string of at most 56 characters " +
          "with no whitespace or control characters",
      });
    }
    const response = catalog.list({
      ...(q.type !== undefined ? { type: q.type } : {}),
      ...(q.payTo !== undefined ? { payTo: q.payTo } : {}),
      ...(q.scheme !== undefined ? { scheme: q.scheme } : {}),
      ...(q.network !== undefined ? { network: q.network } : {}),
      ...(q.extensions !== undefined ? { extensions: q.extensions } : {}),
      ...(assetFilter.value !== undefined ? { asset: assetFilter.value } : {}),
      ...(q.limit !== undefined ? { limit: Number(q.limit) } : {}),
      ...(q.offset !== undefined ? { offset: Number(q.offset) } : {}),
    });
    if (!trust && !payability) return response;
    let items: TrustedDiscoveryResource[] = trust
      ? await annotateTrust(
          response.items,
          trust,
          (url) => catalog.isVerifiedOwner(url),
          (url) => catalog.isEverVerified(url),
        )
      : response.items;
    if (payability) items = await annotatePayability(items, payability);
    let before = items.length;
    if (q.verified_only === "true") items = filterVerifiedOnly(items);
    if (q.payable_only === "true") items = filterPayableOnly(items);
    if (q.verified_only === "true" || q.payable_only === "true") {
      // `total` must describe what the caller can actually page through. The
      // catalog computes it before either filter exists, so applying one
      // afterwards used to leave `items: []` sitting next to `total: 1` — a
      // response that contradicts itself, which invites a client to distrust
      // every other number in it. Reduced by what this page dropped, across
      // BOTH filters combined (either can drop a listing the other kept).
      const dropped = before - items.length;
      return {
        ...response,
        items,
        pagination: { ...response.pagination, total: Math.max(0, response.pagination.total - dropped) },
      };
    }
    return { ...response, items };
  });

  app.get<{ Querystring: SearchQuery }>("/discovery/search", async (request, reply) => {
    const q = request.query;
    if (typeof q.query !== "string" || q.query.length === 0) {
      return reply
        .status(400)
        .send({ error: "invalid_query", detail: "the `query` parameter is required" });
    }
    if (q.verified_only === "true" && verifiedOnlyUnanswerable()) {
      return reply.status(400).send(verifiedOnlyRefusal());
    }
    const response = catalog.search({
      query: q.query,
      ...(q.type !== undefined ? { type: q.type } : {}),
      ...(q.payTo !== undefined ? { payTo: q.payTo } : {}),
      ...(q.scheme !== undefined ? { scheme: q.scheme } : {}),
      ...(q.network !== undefined ? { network: q.network } : {}),
      ...(q.extensions !== undefined ? { extensions: q.extensions } : {}),
      ...(q.limit !== undefined ? { limit: Number(q.limit) } : {}),
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
    });
    if (!trust && !payability) return response;
    // Annotate, then verified-first within the relevance ranking (stable), or
    // hard-filter when the caller asked for verified_only.
    let resources: TrustedDiscoveryResource[] = trust
      ? await annotateTrust(
          response.resources,
          trust,
          (url) => catalog.isVerifiedOwner(url),
          (url) => catalog.isEverVerified(url),
        )
      : response.resources;
    if (payability) resources = await annotatePayability(resources, payability);
    resources =
      q.verified_only === "true" ? filterVerifiedOnly(resources) : rerankVerifiedFirst(resources);
    if (q.payable_only === "true") resources = filterPayableOnly(resources);
    return { ...response, resources };
  });

  return app;
}

/**
 * Re-audit: derive the spend-policy bucket key from a client-supplied payTo.
 * payTo is attacker-controlled and was previously used raw, so a JSON object or
 * a multi-kilobyte string (up to the body limit) minted a fresh bucket on every
 * request — defeating the per-payTo rate limit and growing the policy Map with
 * attacker-chosen keys. Anything that is not a plausibly-shaped Stellar address
 * string collapses into one shared bucket, which cannot earn free settles.
 */
/**
 * G-13 — x402 conformance for facilitator error responses.
 *
 * `x402-specification-v2.md` §5.3 marks `success`, `transaction` and `network`
 * REQUIRED on a SettleResponse (`transaction` is the empty string when
 * settlement failed), and §5.4 marks `isValid` REQUIRED on a VerifyResponse.
 * Our refusals returned `{error, reason}` and omitted all of them.
 *
 * That is not an ergonomics problem, it is non-conformance, and it had a
 * concrete cost: `HTTPFacilitatorClient` requires `"success" in data` before it
 * will build a structured `SettleError` (`@x402/core/http`, index.js:1120).
 * Without the field it throws a GENERIC error instead, whose message happens to
 * carry the body as text — which is why every facilitator refusal reached the
 * seller as an unexplained empty 402 until the seller was patched to dig the
 * reason out of an error string. Conformance fixes that at the source, for every
 * client, not just the one seller we control.
 *
 * The legacy `error`/`reason` fields are KEPT alongside. Extra fields are
 * permitted, and removing them would break anything already reading them —
 * including our own seller. This change is strictly additive.
 */
function settleError(network: string, errorReason: string, extra: Record<string, unknown> = {}) {
  return { success: false, transaction: "", network, errorReason, ...extra };
}
function verifyError(invalidReason: string, extra: Record<string, unknown> = {}) {
  return { isValid: false, invalidReason, ...extra };
}

/**
 * RFP gap #2 — EXTENSION-RESPONSES header value, hardened before it ever
 * reaches `reply.header`.
 *
 * `catalogOutcome.reason` is, today, always one of the fixed
 * `CatalogOutcomeReason` enum values from src/bazaar.ts — never
 * user-controlled free text (confirmed: every rejection branch in
 * BazaarCatalog.upsertFromPayment reports a hardcoded string literal, not any
 * part of the client-supplied payload or a merchant's catalog metadata). This
 * function is defense-in-depth against that invariant ever drifting — a
 * future reason added without updating this file, or a refactor that
 * accidentally threads through a real error message, must still produce a
 * safe header rather than a header-injection or unbounded-size vector:
 *  - strip CR/LF and other control characters (header-injection surface —
 *    HTTP header values must not contain raw newlines);
 *  - cap length well under any real reason string, so a runaway value is
 *    truncated rather than blown up into an oversized header.
 */
const MAX_EXTENSION_RESPONSES_HEADER_CHARS = 512;
function sanitizeExtensionResponsesReason(reason: string): string {
  // eslint-disable-next-line no-control-regex -- deliberately stripping control chars, not matching them for another purpose
  const stripped = reason.replace(/[\r\n\x00-\x1f\x7f]/g, "");
  return stripped.length > MAX_EXTENSION_RESPONSES_HEADER_CHARS
    ? stripped.slice(0, MAX_EXTENSION_RESPONSES_HEADER_CHARS)
    : stripped;
}
function buildExtensionResponsesHeader(outcome: CatalogOutcome): string {
  // Deliberately widened to `string`, not CatalogOutcomeReason: sanitizing
  // (stripping control chars, truncating) can produce a value the fixed enum
  // no longer describes, so forcing it back into that narrower type would be
  // a false type-level promise. The header is serialized data, not a typed
  // API response — the wire consumer reads it as a bare string either way.
  const safe: { cataloged: boolean; reason?: string } = { cataloged: outcome.cataloged };
  if (outcome.reason !== undefined) {
    safe.reason = sanitizeExtensionResponsesReason(outcome.reason);
  }
  return JSON.stringify({ bazaar: safe });
}

/** Longest possible asset filter value. A Stellar contract address (SAC) is
 *  exactly 56 base32 characters, so anything longer cannot be one. Bounding the
 *  value keeps an arbitrarily long query string out of the per-request scan. */
const MAX_ASSET_FILTER_LEN = 56;

/**
 * Validate the `asset` query param for GET /discovery/resources.
 *
 * Returns `{ ok: true, value }` with the trimmed asset, `{ ok: true }` when the
 * param was absent (no filter), or `{ ok: false }` when it is malformed and the
 * route must answer 400.
 *
 * DELIBERATELY NOT a full Stellar address check. The value is compared by exact
 * string equality against stored `accepts[].asset` and nothing else — it never
 * reaches SQL (the catalog filter is an in-memory Map scan; every statement in
 * store.ts is a literal with bound `?` args), and it never reaches Soroban RPC.
 * So the only real hazards are an unbounded value and a value that is obviously
 * not an address at all, both of which are caught here. A well-formed-looking
 * 56-char string that is not a real SAC is ACCEPTED and simply matches nothing,
 * which is the honest answer: the facilitator is asset-agnostic and has no
 * registry of legitimate assets to check against (docs/security-audit.md:92 —
 * the asset allowlist was evaluated and deliberately not adopted). Rejecting it
 * would imply an allowlist that does not exist.
 *
 * Control characters (NUL included) and internal whitespace are refused rather
 * than stripped: an address containing them is malformed, and silently
 * normalising it would let two different inputs collapse onto one filter.
 */
export function parseAssetFilter(
  raw: string | undefined,
): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false };
  if (trimmed.length > MAX_ASSET_FILTER_LEN) return { ok: false };
  // Any remaining whitespace is INTERNAL (the ends are already trimmed), and
  // any control character — including a NUL — is refused outright.
  // eslint-disable-next-line no-control-regex -- deliberately matching control chars
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

export function policyBucketKey(payTo: unknown): string {
  // Delegates to the SAME derivation the catalog uses. It used to reimplement
  // the rule, which is how the two drifted: identical intent, two copies, no
  // test that they agreed. See BazaarCatalog.canonicalPayTo.
  return BazaarCatalog.canonicalPayTo(payTo) ?? "<no-payto>";
}

/**
 * Fix 2: cheap structural check that `payload.transaction` is a base64 Stellar
 * transaction envelope, without a network round-trip. Parses XDR only — it does
 * NOT validate signatures, sequence, or fees (that is the scheme's re-simulation
 * job). A malformed/garbage string is rejected here so it never reaches an RPC
 * simulation. The passphrase is irrelevant to XDR structure, so any value works.
 * Networks.TESTNET is used as a required-but-semantically-unused argument — any
 * passphrase value produces the same structural parse result.
 */
function isParseableTransactionXdr(payload: PaymentPayload): boolean {
  const tx = (payload as { payload?: { transaction?: unknown } }).payload?.transaction;
  if (typeof tx !== "string" || tx.length === 0) return false;
  try {
    TransactionBuilder.fromXDR(tx, Networks.TESTNET);
    return true;
  } catch {
    return false;
  }
}

/**
 * The settled transaction's own hash, as a hex string — the /settle dedup
 * key. Unlike isParseableTransactionXdr above, the REAL network passphrase
 * matters here: Transaction.hash() folds the network ID into what it hashes
 * (TransactionBase#signatureBase()), so parsing with the wrong passphrase
 * produces a different hash for the same envelope — silently defeating
 * dedup, not just computing a "wrong but harmless" value. getNetworkPassphrase
 * is @x402/stellar's own CAIP-2 -> passphrase mapping, the same one
 * ExactStellarScheme itself resolves from `network` internally, so this can
 * never drift from what the real settle path uses.
 *
 * TransactionBuilder.fromXDR returns either a Transaction or a
 * FeeBumpTransaction depending on the envelope's own type byte — confirmed
 * both extend the shared TransactionBase and both expose hash() with the
 * same synchronous, side-effect-free contract (hash(this.signatureBase())),
 * so this is safe for both an `exact` and an `upto` scheme payload, and
 * whether or not the buyer's own envelope happens to be a fee bump.
 *
 * Returns undefined only when the envelope failed to parse under the real
 * passphrase — isParseableTransactionXdr's own testnet-passphrase parse can
 * succeed while this one throws only in the pathological case of a payload
 * whose structure happens to validate against one passphrase in a way that
 * depends on it, which real Stellar XDR structure never does; kept as a
 * defensive fallback (caller then skips dedup rather than 500ing) instead of
 * assumed unreachable.
 */
function settlementTxHash(payload: PaymentPayload, network: Network): string | undefined {
  const tx = (payload as { payload?: { transaction?: unknown } }).payload?.transaction;
  if (typeof tx !== "string" || tx.length === 0) return undefined;
  try {
    const passphrase = getNetworkPassphrase(network);
    return TransactionBuilder.fromXDR(tx, passphrase).hash().toString("hex");
  } catch {
    return undefined;
  }
}

// Install before anything can settle. Announces itself loudly — see rpcstatus.ts.
installRpcStatusCapture();

const isDirectRun = process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isDirectRun) {
  const config = loadConfig();
  // Durable catalog. Unset CATALOG_DB_URL means in-memory only — the catalog
  // works, and nothing survives a restart, which is exactly the state this
  // milestone exists to end. Say so at boot rather than letting an operator
  // discover it from an empty /discovery/resources after a deploy.
  const store = config.catalogDbUrl
    ? new LibsqlCatalogStore(config.catalogDbUrl, config.catalogDbAuthToken)
    : undefined;
  if (!store) {
    console.warn(
      "[catalog] CATALOG_DB_URL is not set — running IN-MEMORY. Listings and ownership bindings will be " +
        "lost on every restart and every idle spin-down. Set CATALOG_DB_URL to a libSQL/Turso database.",
    );
  }
  const catalog = await BazaarCatalog.create(store);
  const { createTrustResolver } = await import("./trust.js");
  const trust = createTrustResolver({
    verificationApiUrl: config.verificationApiUrl,
    // Was an inline ternary duplicating the same pair a third time (f1d078b).
    // Now the one shared map, so this cannot drift from upto.ts and bond.ts.
    rpcUrl: config.rpcUrl ?? defaultRpcFor(config.network),
  });
  // Item 2 — live payability check (BUILD-PLAN). Same shared-map discipline
  // as trust's rpcUrl above: Horizon's URL and the network passphrase both
  // come from rpc-defaults.ts, not a local re-derivation.
  //
  // Unlike trust's rpcUrl, which is OPTIONAL there (undefined just skips the
  // live wasm-hash cross-check, a degraded-but-valid mode), payability has no
  // RPC-less mode at all — without it, name() can never be simulated and
  // every asset resolves to "unknown" forever. defaultRpcFor returning
  // undefined is already documented as unreachable in production (it only
  // happens for a network with no configured default, which config.network's
  // own type never allows); fail loudly here rather than silently build a
  // resolver that can never do its job.
  const rpcUrl = config.rpcUrl ?? defaultRpcFor(config.network);
  if (!rpcUrl) {
    throw new Error(
      `No RPC URL available for network "${config.network}" — set STELLAR_RPC_URL explicitly`,
    );
  }
  const { createPayabilityResolver } = await import("./payability.js");
  const payability = createPayabilityResolver({
    rpcUrl,
    horizonUrl: horizonUrlFor(config.network),
    networkPassphrase: networkPassphraseFor(config.network),
  });
  // Initial reservation is still the fee-ceiling estimate (worst case, since
  // the real fee is not known until facilitator.settle() actually submits —
  // see policy.ts's own header comment), but G-10 adjusts it down to the
  // real tx.fee immediately after, then to the real fee_charged once
  // confirmed. `store` persists reservations so a crash between submit and
  // reconcile cannot lose or double-count spend; omitted (no CATALOG_DB_URL)
  // means exactly pre-G-10 in-memory-only behaviour.
  const policy = createSpendPolicy({
    network: config.network,
    rateWindowMs: config.spend.rateWindowMs,
    spendCeilingStroops: config.spend.ceilingStroops,
    spendWindowMs: config.spend.windowMs,
    perSettleEstimateStroops: config.maxTransactionFeeStroops,
    perUrlMax: config.spend.perUrlMax,
    perPayToMax: config.spend.perPayToMax,
    unboundPoolMax: config.spend.unboundPoolMax,
    ...(store ? { store } : {}),
  });
  await policy.boot();
  // Fix 3: sponsor balance guard. Derive the sponsor public key and poll its XLM
  // balance from Horizon. The first check is not awaited (startup is not blocked);
  // a failed check leaves settle allowed (fail open).
  const { Keypair } = await import("@stellar/stellar-sdk");
  const sponsorPub = Keypair.fromSecret(config.sponsorSecretKey).publicKey();
  const horizonUrl = horizonUrlFor(config.network);
  const balanceGuard = new BalanceGuard({
    fetchBalanceStroops: () => fetchXlmBalanceStroops(horizonUrl, sponsorPub),
    softFloorStroops: config.balance.softFloorStroops,
    hardFloorStroops: config.balance.hardFloorStroops,
    intervalMs: config.balance.intervalMs,
  });
  balanceGuard.start();


  // Bond registration is opt-in by contract ID, same convention as uptoContractId
  // above — unset means bonding is entirely inactive, /settle unchanged. The
  // both-or-neither invariant already enforced in config.ts guarantees the admin
  // key is present whenever the contract ID is.
  const bondEscrow: BondEscrowOptions | undefined = config.bondEscrowContractId
    ? {
        contractId: config.bondEscrowContractId,
        adminSecretKey: config.bondEscrowAdminSecretKey!,
        network: config.network,
        rpcUrl: config.rpcUrl,
        maxTransactionFeeStroops: config.maxTransactionFeeStroops,
      }
    : undefined;
  if (!bondEscrow) {
    console.warn(
      "[bond] BOND_ESCROW_CONTRACT_ID is not set — settlements will NOT be registered with the bond " +
        "contract. No payer gets dispute standing for any settlement. This is expected until the bond " +
        "system is deployed and configured; see docs/bond-escrow-deployment.md.",
    );
  }

  // Operator Console. Requires BOTH adminSecret and a real Turso store — the
  // kill switch's durability requirement ("survives restarts") has nowhere
  // to persist to in in-memory mode, so ADMIN_SECRET set without
  // CATALOG_DB_URL is a boot-time misconfiguration, not a degrade-quietly
  // case, same both-or-neither posture as bondEscrow above. FAILS CLOSED
  // (see admin.ts's KillSwitch.hydrate doc comment) — a Turso read failure
  // during hydration propagates out of this block and aborts boot, same as
  // every other fatal misconfiguration in this file.
  let admin: AdminOptions | undefined;
  if (config.adminSecret) {
    if (!store) {
      throw new Error(
        "[config] ADMIN_SECRET is set but CATALOG_DB_URL is not — the Operator Console's kill switch " +
          "cannot survive a restart without a real Turso database. Set CATALOG_DB_URL, or unset " +
          "ADMIN_SECRET to run without the console.",
      );
    }
    const killSwitch = await KillSwitch.hydrate(store, config.operatorKillSwitchDefault ?? false);
    admin = { adminSecret: config.adminSecret, killSwitch, store };
  } else {
    console.warn(
      "[admin] ADMIN_SECRET is not set — the Operator Console (kill switch, dashboard, audit log) is " +
        "disabled. No /admin/* route is registered. Set ADMIN_SECRET to enable it.",
    );
  }

  // Hoisted rather than inlined into buildServer(...): the channel monitor below
  // needs the SAME ChannelPool instance the facilitator settles through, and a
  // second buildFacilitator() call would construct a second, disconnected pool.
  const built = buildFacilitator(config);
  // Circle Gateway Nanopayments (opt-in; see src/gateway.ts). Imported lazily so
  // a deployment that never sets GATEWAY_FACILITATOR_URL never loads the SDK.
  const gateway = config.gatewayUrl
    ? (await import("./gateway.js")).createGatewayProvider({ url: config.gatewayUrl })
    : undefined;
  if (gateway) {
    console.log(`[gateway] Circle Gateway Nanopayments enabled via ${config.gatewayUrl}`);
  }
  const app = await buildServer(
    built,
    catalog,
    trust,
    policy,
    {},
    balanceGuard,
    config.network,
    bondEscrow,
    admin,
    payability,
    rpcUrl,
    sponsorPub,
    gateway,
  );

  // Basic alerting (spec §6) — only meaningful with a console to read the
  // audit log through, so this starts only when admin is configured.
  if (admin) {
    startAlertPoller({
      logger: { warn: (obj, msg) => app.log.warn(obj, msg), error: (obj, msg) => app.log.error(obj, msg) },
      store: admin.store,
      poolStatus: () => built.pool!.status(),
      balanceStatus: () => balanceGuard.status(),
      fetchBalanceStroops: () => fetchXlmBalanceStroops(horizonUrl, sponsorPub),
      softFloorStroops: config.balance.softFloorStroops,
      // Shared with the balance/channel guards' own polling cadence, same
      // "one combined request budget, not several independently-tunable
      // intervals" reasoning as config.ts's own comment on balance.intervalMs.
      intervalMs: config.balance.intervalMs,
    });
  }

  // Channel-account balance monitor. The pool's disable()/enable() shipped fully
  // implemented and tested with NO production caller, so an account drifting
  // toward the Stellar minimum reserve stayed `available` and kept being handed
  // out until a settlement using it failed on-chain — the gap named in
  // docs/deploy-runbook.md §11. This is that caller.
  //
  // PUBLIC keys only, derived here the same way sponsorPub is above. The monitor
  // is never given a secret: there is nothing in its scope that could leak one.
  // They cannot be read off the pool instead — its address sets are private by
  // design and status() returns counts only.
  const channelAddresses = config.channelAccountSecretKeys.map(
    (secret) => Keypair.fromSecret(secret).publicKey(),
  );
  const channelMonitor = createChannelMonitor({
    pool: built.pool,
    addresses: channelAddresses,
    fetchBalanceStroops: (address) => fetchXlmBalanceStroops(horizonUrl, address),
    floorStroops: config.channelAccountMinStroops,
    // Shared with the sponsor guard on purpose — see config.ts. What matters is
    // the combined Horizon request budget, not two independently tunable knobs.
    intervalMs: config.balance.intervalMs,
    logger: {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
      error: (msg) => app.log.error(msg),
    },
  });
  channelMonitor.start();
  // P3 — sponsor funding asserted AT BOOT, with the fix in the error. The
  // polling balance guard exists for drain DURING operation; this exists for
  // the setup mistake, which otherwise surfaces mid-payment as an
  // "Unexpected settlement error: Account not found" that reads like a code
  // defect (it cost this repo a diagnosis round on 2026-08-12). Pattern from
  // Turnpike's boot preflight, Apache-2.0, credited. Fail fast, fail
  // explaining itself.
  try {
    await assertSponsorFunded(horizonUrl, sponsorPub);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  app.listen({ port: config.port, host: config.host }).catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
  // Boot-time re-proof, UNAWAITED and after listen() on purpose: the badge is
  // per-process while the latch is durable, so every restart serves
  // proven-unconfirmed for entries that were verified — until this pass
  // re-fetches each one's live 402 through the same SSRF-guarded prober the
  // settle path uses. The prober's cold-start retry ladder can run minutes
  // against a sleeping seller, and a reviewer's first request must never wait
  // on it. Progress is observable as `reverifyPending` on /health. See
  // reverifyLatchedAtBoot for why this cannot GRANT verification, only
  // re-display it.
  void catalog.reverifyLatchedAtBoot(verifyResourceOwnership);
}

/** Boot-time sponsor preflight. Exported for tests; never called by buildServer
 *  (hundreds of test servers must not touch Horizon). */
export async function assertSponsorFunded(horizonUrl: string, publicKey: string): Promise<void> {
  let res: Response;
  try {
    // Bounded: errors were always caught and fail-open, but a black-holing
    // Horizon HANGS rather than errors, and an unbounded fetch here stalls
    // boot indefinitely. 5s is generous for one account GET; on abort the
    // TimeoutError lands in the same catch and the same fail-open applies.
    res = await fetch(`${horizonUrl}/accounts/${publicKey}`, {
      signal: AbortSignal.timeout(5_000),
    });
  } catch (err) {
    // Horizon unreachable is NOT a config error — warn and let the polling
    // guard take over, same fail-open stance it has always had.
    console.warn(`[boot] sponsor preflight skipped — Horizon unreachable: ${String(err)}`);
    return;
  }
  if (res.status === 404) {
    throw new Error(
      `Sponsor account ${publicKey} does not exist on this network, so it cannot sponsor settlement fees.\n` +
        `  Fund it:  curl "https://friendbot.stellar.org/?addr=${publicKey}"\n` +
        `  (testnet only — on pubnet, fund it from a real account)`,
    );
  }
  if (!res.ok) {
    console.warn(`[boot] sponsor preflight inconclusive (Horizon HTTP ${res.status}) — polling guard will retry`);
    return;
  }
  const body = (await res.json()) as { balances?: Array<{ asset_type?: string; balance?: string }> };
  const native = body.balances?.find((b) => b.asset_type === "native");
  if (!native || Number(native.balance) <= 0) {
    throw new Error(
      `Sponsor account ${publicKey} holds no XLM, so it cannot pay settlement fees.\n` +
        `  Fund it:  curl "https://friendbot.stellar.org/?addr=${publicKey}"`,
    );
  }
  // The happy path SAYS SO. A check silent on success reads identically to a
  // check that did not run — the operator's exact observation on the first
  // production boot after this control merged (compounded that day by the
  // running build predating the merge, so silence truly meant absent). One
  // line makes silent-pass, loud-fail, and not-deployed three different
  // states. Same lesson as every silent skip in the register.
  console.warn(`[boot] sponsor preflight ok — ${publicKey.slice(0, 8)}… holds ${native.balance} XLM`);
}

/** Fetch the account's native (XLM) balance from Horizon, in stroops. Throws on
 * any error (the guard catches and degrades to "unknown"). */
async function fetchXlmBalanceStroops(horizonUrl: string, publicKey: string): Promise<number> {
  const res = await fetch(`${horizonUrl}/accounts/${publicKey}`);
  if (!res.ok) throw new Error(`Horizon HTTP ${res.status}`);
  const body = (await res.json()) as { balances?: Array<{ asset_type?: string; balance?: string }> };
  const native = body.balances?.find((b) => b.asset_type === "native");
  if (!native?.balance) throw new Error("no native balance on sponsor account");
  // Horizon reports XLM with 7 decimals; convert to integer stroops.
  return Math.round(Number(native.balance) * 10_000_000);
}

/**
 * G-10 — the RPC's transaction-history retention window, measured LIVE
 * against both DEFAULT_RPC endpoints (rpc-defaults.ts) this facilitator
 * actually uses, via a plain JSON-RPC `getHealth` POST to each:
 *
 *   testnet -> ledgerRetentionWindow: 120960
 *             oldestLedgerCloseTime 1793049912, latestLedgerCloseTime 1793654760
 *             (604848s / 120959 ledgers = ~5.00s/ledger = 7.00 days)
 *   pubnet  -> ledgerRetentionWindow: 120960 (same value)
 *
 * Both measured 2026-11-02. The official docs disagree with each other
 * across versions (24h in one page, 7 days in the current reference, 2h on
 * a third-party provider's docs) — this number came from asking the actual
 * endpoints, not from picking a doc to trust. A conservative MARGIN below
 * the measured 7 days, not the exact figure: retention is an operator
 * setting on someone else's infrastructure and could legitimately be
 * shorter on a future provider change; treating "maybe not found yet" as
 * "definitely past retention" too early would mark a reservation
 * unreconcilable while a real answer was still available.
 */
const RPC_RETENTION_WINDOW_MS = 5 * 24 * 60 * 60 * 1000; // 5 days — margin below the measured 7

/**
 * Reconcile one spend reservation against the real on-chain outcome.
 * Fire-and-forget at BOTH call sites (immediately after a settlement
 * submits, and at boot for reservations SpendPolicy.boot() re-seeded) —
 * never awaited by anything that could fail a request because of it.
 *
 * NOT_FOUND is retried with backoff for a SHORT window (this reconciles a
 * transaction @x402/stellar's own pollForTransaction already waited on
 * before returning, so an immediate NOT_FOUND is almost always propagation
 * lag, not a real gap) before falling back to the reservation's AGE to
 * decide "keep trying later" from "past the RPC's retention window,
 * genuinely unreconcilable" — never the other way around, and never
 * guessed from a single NOT_FOUND.
 */
async function reconcileSpendReservation(opts: {
  policy: SpendPolicy;
  reservation: number | undefined;
  hash: string;
  reservedAt: number;
  rpcServer: rpc.Server | undefined;
  log: (msg: string) => void;
  now?: () => number;
  delayFn?: (ms: number) => Promise<void>;
}): Promise<void> {
  if (!opts.rpcServer || opts.reservation === undefined) return;
  const now = opts.now ?? Date.now;
  const delay = opts.delayFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const NOT_FOUND_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

  for (const waitMs of [0, ...NOT_FOUND_RETRY_DELAYS_MS]) {
    if (waitMs > 0) await delay(waitMs);
    let txResult;
    try {
      txResult = await opts.rpcServer.getTransaction(opts.hash);
    } catch (err) {
      opts.log(
        `[policy] reconciliation getTransaction(${opts.hash.slice(0, 12)}…) failed: ` +
          `${String((err as Error)?.message ?? err)} — will retry`,
      );
      continue;
    }
    if (txResult.status === "SUCCESS" || txResult.status === "FAILED") {
      let feeCharged: number;
      try {
        feeCharged = Number(
          (txResult as { resultXdr: { feeCharged(): { toString(): string } } }).resultXdr
            .feeCharged()
            .toString(),
        );
      } catch (err) {
        opts.log(
          `[policy] could not decode feeCharged for ${opts.hash.slice(0, 12)}… ` +
            `(${String((err as Error)?.message ?? err)}) — reservation stays at its submitted-fee estimate`,
        );
        return;
      }
      await opts.policy.adjustReservation(opts.reservation, feeCharged, "reconciled");
      return;
    }
    // NOT_FOUND. Fall through to the next retry delay, unless the
    // reservation is already old enough that NOT_FOUND means "past
    // retention" rather than "not propagated yet".
    if (now() - opts.reservedAt > RPC_RETENTION_WINDOW_MS) {
      await opts.policy.adjustReservation(
        opts.reservation,
        opts.policy.reservedStroops(opts.reservation) ?? 0,
        "unreconcilable",
      );
      return;
    }
  }
  // Exhausted the short retry budget, still NOT_FOUND, and not yet past
  // retention: genuinely "not confirmed yet" rather than "gone". Nothing
  // further happens here — the reservation stays 'open' at its submitted-
  // fee amount, and if it survives a restart, SpendPolicy.boot() will
  // re-seed it and a LATER reconciliation (triggered by whatever boot-time
  // caller exists for that path) gets another chance with a now-much-older
  // reservedAt, which is what actually decides unreconcilable — not this
  // short-lived retry budget giving up.
  opts.log(
    `[policy] reconciliation for ${opts.hash.slice(0, 12)}… still NOT_FOUND after ${
      NOT_FOUND_RETRY_DELAYS_MS.length
    } retries — leaving the reservation open at its submitted-fee estimate; a later reconciliation attempt will retry`,
  );
}
