# Circle Gateway Nanopayments (opt-in)

The facilitator can verify and settle [Circle Gateway Nanopayments](https://developers.circle.com/gateway/nanopayments)
alongside its native Stellar settlement. This follows Circle's guide for facilitator
operators ([Integrate nanopayments into your existing facilitator](https://developers.circle.com/gateway/nanopayments/howtos/facilitator-integration)).

It is **off by default**. With `GATEWAY_FACILITATOR_URL` unset, no Gateway code runs and
every route behaves exactly as before.

## How it routes

A payment is a Gateway batch payment when its requirements carry
`extra.name === "GatewayWalletBatched"` (Circle's `isBatchPayment`). Only those are sent to
Circle. Everything else stays on the Stellar pipeline, untouched.

| Route | Gateway batch payment | Anything else |
|---|---|---|
| `POST /verify` | Circle `verify` | Stellar path |
| `POST /settle` | Circle `settle` (called directly, per Circle's guidance) | Stellar path |
| `GET /supported` | Gateway kinds merged with Stellar kinds | Stellar kinds |

The router sits in front of the Stellar pipeline on purpose. XDR parsing, the sponsor
balance guard, channel-pool acquire and release, stroop-denominated spend policy, bond
registration and the Stellar settlement dedup are all Stellar machinery with no meaning for
a Gateway authorization. Gateway does its own screening and settlement accounting.

## Configuration

| Variable | Meaning |
|---|---|
| `GATEWAY_FACILITATOR_URL` | Circle Gateway API base URL. `https` only; a malformed or non-https value fails the boot. Arc testnet: `https://gateway-api-testnet.circle.com` |

## Operator kill switch

The operator kill switch covers Gateway too. While it is on, `POST /settle` for a Gateway
batch payment returns `503` with `{"error":"service_paused"}` and Circle is never called, the
same as for a Stellar payment. `/verify` is read-only and keeps working.

## Failure behaviour

- Every call to Circle has a timeout (default 15 s). A timeout returns `502` with
  `gateway_timeout`. After a settle timeout the outcome is unknown (Circle may still have
  settled), so callers should retry the same payload: Circle rejects a replay rather than
  charging twice.
- Gateway unreachable or erroring on `/verify` or `/settle`: `502` with `gateway_unavailable`.
- Metrics: a failed Gateway settle is counted under `other` in `vellar_settle_errors_total`
  (its `reason` label is a deliberately closed set), and every Gateway settle is counted in
  `vellar_settle_total` and `vellar_settle_duration_seconds`. `vellar_verify_total` has only
  an `outcome` label, so a failed Gateway verify is counted as `failure` there.
- Gateway unreachable on `/supported`: the Stellar kinds are still served.
- Gateway-reported failures (for example an insufficient Gateway balance) are passed through
  to the caller unchanged.

## Not covered here

Stellar-only features do not apply to Gateway payments: the Bazaar catalog-on-settle hook,
spend-policy budgets and bond registration run inside the Stellar settle pipeline. How
Gateway settlements should appear in the Bazaar is tracked separately.

Code: `src/gateway.ts` (Circle SDK adapter, loaded only when the URL is set), `src/gatewayCore.ts`
(SDK-free routing helpers), routing in `src/server.ts`, config in `src/config.ts`, tests in
`src/gateway.test.ts`.
