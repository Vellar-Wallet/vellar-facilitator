# Gateway on Arc testnet: end-to-end check

`e2e/gateway-arc-testnet.mjs` proves, with a real payment, that a Vellar facilitator
verifies and settles a Circle Gateway Nanopayment on Arc testnet and lists the resource in
the Bazaar. It is issue #121. Nothing in it is mocked.

It signs a payment with Circle's own `BatchEvmScheme`, then calls Vellar's `/verify` and
`/settle` the way a seller's resource server does. Vellar forwards both to Circle's Gateway
API, then catalogs the resource.

## One-time setup

1. **A buyer wallet.** Any EVM private key you control that is used only for this test.
2. **Testnet USDC on Arc.** Request it from Circle's faucet at https://faucet.circle.com
   (choose Arc Testnet; if it is not listed, follow the Arc testnet funding steps in Circle's docs) for the buyer address.
3. **A seller address.** Any EVM address that will receive the payment. It does not need a key.
4. **A running facilitator pointed at Circle's testnet Gateway:**

   ```bash
   GATEWAY_FACILITATOR_URL=https://gateway-api-testnet.circle.com npm start
   ```

   Run it however you normally run the facilitator (locally, or the deployed testnet one).

## Run it

First run, with a deposit so the buyer has a Gateway balance (the deposit sends an on-chain
transaction from the buyer wallet, so it needs a little Arc testnet USDC for gas):

```bash
FACILITATOR_URL=http://127.0.0.1:4022 \
BUYER_PRIVATE_KEY=0x... \
SELLER_ADDRESS=0x... \
DEPOSIT_USDC=1 \
npm run e2e:gateway-arc
```

Later runs can leave out `DEPOSIT_USDC`. Each run pays `AMOUNT` atomic USDC (default 10000,
which is $0.01).

## What a pass looks like

```
PASS  supported_advertises_gateway_kind  (eip155:5042002)
PASS  payment_signed
PASS  verify_via_vellar
PASS  settle_via_vellar  (ref <Circle batch reference>)
PASS  listed_in_bazaar  (https://vellar.xyz/e2e/gateway-arc)
ALL STEPS PASSED
```

Evidence (including the settle response and the buyer's Gateway balance before and after) is
written to `e2e/evidence/gateway-arc.json`. That directory is git-ignored; attach the file to
issue #121 and keep the terminal output for the demo video.

## Reading a failure

| Failing step | Likely cause |
|---|---|
| `supported_advertises_gateway_kind` | `GATEWAY_FACILITATOR_URL` is not set on the facilitator, or Circle's `/supported` was unreachable |
| `verify_via_vellar` | The buyer has no Gateway balance (run with `DEPOSIT_USDC`), or the signature or requirements do not match what Circle expects. The response body is in the evidence file |
| `settle_via_vellar` with `gateway_timeout` | Circle did not answer within 15 s. Settle outcome is unknown; retry |
| `settle_via_vellar` with `service_paused` | The operator kill switch is on |
| `listed_in_bazaar` | Settlement worked but cataloging was refused. Read the `extension-responses` value in the evidence file |

## Limits

- This script, as shipped, has been run only against a local stub of Circle's API, which
  checks the signing, request shape and routing. It has not been run against Circle's real
  testnet. Issue #121 stays open until someone runs it there and attaches the evidence.
- Nanopayments require an EOA buyer. They do not support ERC-1271 smart contract accounts,
  so a smart wallet's on-chain spending limits cannot be enforced on this path.
