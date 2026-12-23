#!/usr/bin/env node
// End-to-end check of the Circle Gateway path on Arc testnet (issue #121).
//
// It drives a RUNNING Vellar facilitator exactly the way a seller's resource
// server would, with a real signed payment:
//
//   1. GET  /supported            the Arc testnet Gateway kind is advertised
//   2.      (optional) deposit    fund the buyer's Gateway balance on Arc
//   3. sign a Gateway batch payment with Circle's own BatchEvmScheme
//   4. POST /verify               Vellar forwards to Circle, expects isValid
//   5. POST /settle               Vellar forwards to Circle, expects success
//   6. GET  /discovery/resources  the resource is listed on eip155:5042002
//
// Nothing here is mocked. Run it against a facilitator started with
//   GATEWAY_FACILITATOR_URL=https://gateway-api-testnet.circle.com
// and see e2e/README.md for the one-time wallet setup.
//
// Env:
//   FACILITATOR_URL     base URL of the Vellar facilitator            (required)
//   BUYER_PRIVATE_KEY   0x... key of an EOA funded on Arc testnet     (required)
//   SELLER_ADDRESS      0x... address that receives the payment       (required)
//   AMOUNT              atomic USDC, 6 decimals; default 10000 = $0.01
//   DEPOSIT_USDC        decimal USDC to deposit into Gateway first, e.g. "1"
//   RESOURCE_URL        https URL to catalog; default https://vellar.xyz/e2e/gateway-arc
//   GATEWAY_CHAIN       Circle chain name; default "arcTestnet"
//   EVIDENCE_FILE       where to write the JSON evidence; default e2e/evidence/gateway-arc.json
//
// The private key is only ever used locally to sign. It is never printed or
// sent anywhere.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { BatchEvmScheme, CHAIN_CONFIGS, GatewayClient } from "@circle-fin/x402-batching/client";

const need = (name) => {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing ${name}. See the header of e2e/gateway-arc-testnet.mjs.`);
    process.exit(2);
  }
  return v;
};

const FACILITATOR_URL = need("FACILITATOR_URL").replace(/\/+$/, "");
const BUYER_PRIVATE_KEY = need("BUYER_PRIVATE_KEY");
const SELLER_ADDRESS = need("SELLER_ADDRESS");
const AMOUNT = process.env.AMOUNT ?? "10000";
const DEPOSIT_USDC = process.env.DEPOSIT_USDC;
const RESOURCE_URL = process.env.RESOURCE_URL ?? "https://vellar.xyz/e2e/gateway-arc";
const CHAIN = process.env.GATEWAY_CHAIN ?? "arcTestnet";
const EVIDENCE_FILE = process.env.EVIDENCE_FILE ?? "e2e/evidence/gateway-arc.json";

if (!/^0x[0-9a-fA-F]{64}$/.test(BUYER_PRIVATE_KEY)) {
  console.error("BUYER_PRIVATE_KEY must be 0x followed by 64 hex characters.");
  process.exit(2);
}
if (!/^0x[0-9a-fA-F]{40}$/.test(SELLER_ADDRESS)) {
  console.error("SELLER_ADDRESS must be a 0x EVM address.");
  process.exit(2);
}

const chain = CHAIN_CONFIGS[CHAIN];
if (!chain) {
  console.error(`Unknown GATEWAY_CHAIN "${CHAIN}".`);
  process.exit(2);
}
const NETWORK = `eip155:${chain.chain.id}`;
const USDC = chain.tokens.USDC.address;

const evidence = { network: NETWORK, facilitator: FACILITATOR_URL, startedAt: new Date().toISOString(), steps: {} };
let failed = false;

function step(name, ok, detail) {
  evidence.steps[name] = { ok, ...detail };
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail?.note ? `  (${detail.note})` : ""}`);
  if (!ok) failed = true;
  return ok;
}

async function post(path, body) {
  const res = await fetch(`${FACILITATOR_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json };
}

async function main() {
  const account = privateKeyToAccount(BUYER_PRIVATE_KEY);
  console.log(`Buyer ${account.address} -> seller ${SELLER_ADDRESS} on ${NETWORK}, amount ${AMOUNT} (atomic USDC)\n`);
  evidence.buyer = account.address;
  evidence.seller = SELLER_ADDRESS;

  // 1. /supported advertises the Gateway kind.
  const supportedRes = await fetch(`${FACILITATOR_URL}/supported`);
  const supported = await supportedRes.json();
  const kind = (supported.kinds ?? []).find(
    (k) => k.network === NETWORK && k.scheme === "exact" && k.extra?.name === "GatewayWalletBatched",
  );
  if (!step("supported_advertises_gateway_kind", Boolean(kind), { note: kind ? NETWORK : `no ${NETWORK} Gateway kind; is GATEWAY_FACILITATOR_URL set?` })) {
    return;
  }
  evidence.steps.supported_advertises_gateway_kind.kind = kind;

  // 2. Optional deposit so the buyer has a Gateway balance to pay from.
  const gateway = new GatewayClient({ chain: CHAIN, privateKey: BUYER_PRIVATE_KEY });
  if (DEPOSIT_USDC) {
    const dep = await gateway.deposit(DEPOSIT_USDC);
    step("deposit_to_gateway", Boolean(dep.depositTxHash), { depositTxHash: dep.depositTxHash, approvalTxHash: dep.approvalTxHash });
  }
  const readBalances = async () => {
    try {
      return JSON.parse(JSON.stringify(await gateway.getBalances(), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    } catch (err) {
      return { unavailable: err?.message ?? String(err) };
    }
  };
  evidence.balancesBefore = await readBalances();
  console.log("Gateway balances:", JSON.stringify(evidence.balancesBefore));

  // 3. Sign the payment exactly as a paying client does.
  const requirements = {
    scheme: "exact",
    network: NETWORK,
    asset: USDC,
    amount: AMOUNT,
    payTo: SELLER_ADDRESS,
    maxTimeoutSeconds: 604900,
    extra: kind.extra,
  };
  const signed = await new BatchEvmScheme(account).createPaymentPayload(2, requirements);
  const discovery = declareDiscoveryExtension({
    input: { example: "vellar-e2e" },
    inputSchema: { properties: { example: { type: "string" } } },
  });
  discovery.bazaar.info.input.method = "GET";
  const paymentPayload = {
    ...signed,
    resource: { url: RESOURCE_URL, description: "Vellar Gateway e2e probe", mimeType: "application/json", serviceName: "Vellar Gateway E2E" },
    accepted: requirements,
    extensions: discovery,
  };
  step("payment_signed", Boolean(signed.payload), {});

  // 4. /verify
  const verify = await post("/verify", { paymentPayload, paymentRequirements: requirements });
  step("verify_via_vellar", verify.status === 200 && verify.json.isValid === true, {
    status: verify.status,
    response: verify.json,
  });
  if (failed) return;

  // 5. /settle
  const settle = await post("/settle", { paymentPayload, paymentRequirements: requirements });
  step("settle_via_vellar", settle.status === 200 && settle.json.success === true, {
    status: settle.status,
    response: settle.json,
    note: settle.json.transaction ? `ref ${settle.json.transaction}` : undefined,
  });
  evidence.extensionResponses = settle.headers.get("extension-responses");
  if (failed) return;

  // 6. The resource shows up in the Bazaar on the Arc network.
  const listRes = await fetch(`${FACILITATOR_URL}/discovery/resources?network=${encodeURIComponent(NETWORK)}`);
  const list = await listRes.json();
  const listed = JSON.stringify(list).includes(new URL(RESOURCE_URL).origin + new URL(RESOURCE_URL).pathname);
  step("listed_in_bazaar", listed, { note: listed ? RESOURCE_URL : "not found; cataloging may be unverified or rejected, see extension-responses" });

  evidence.balancesAfter = await readBalances();
}

try {
  await main();
} catch (err) {
  step("unexpected_error", false, { note: err?.message ?? String(err) });
}

evidence.finishedAt = new Date().toISOString();
evidence.passed = !failed;
mkdirSync(dirname(EVIDENCE_FILE), { recursive: true });
writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2) + "\n");
console.log(`\n${failed ? "FAILED" : "ALL STEPS PASSED"}. Evidence written to ${EVIDENCE_FILE}`);
process.exit(failed ? 1 : 0);
