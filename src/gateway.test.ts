import { Keypair } from "@stellar/stellar-sdk";
import type { PaymentRequirements } from "@x402/core/types";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BazaarCatalog } from "./catalog.js";
import { loadConfig } from "./config.js";
import { buildFacilitator } from "./facilitator.js";
import { createGatewayProvider, mergeSupported, type GatewayClientLike } from "./gateway.js";
import { buildServer } from "./server.js";
import { fakeChannelAccountSecretKeys } from "./testChannelPoolKeys.js";

const testConfig = {
  port: 0,
  host: "127.0.0.1",
  network: "stellar:testnet" as const,
  rpcUrl: undefined,
  sponsorSecretKey: Keypair.random().secret(),
  channelAccountSecretKeys: fakeChannelAccountSecretKeys(),
  maxTransactionFeeStroops: 2_000_000,
  channelAccountMinStroops: 5_000_000,
  catalogDbUrl: undefined,
  uptoContractId: undefined,
  bondEscrowContractId: undefined,
  bondEscrowAdminSecretKey: undefined,
  catalogDbAuthToken: undefined,
  verificationApiUrl: undefined,
  spend: { rateWindowMs: 60_000, ceilingStroops: 50_000_000, windowMs: 60_000, perUrlMax: 10, perPayToMax: 100, unboundPoolMax: 10 },
  balance: { softFloorStroops: 100_000_000, hardFloorStroops: 20_000_000, intervalMs: 60_000 },
};

/** An Arc-testnet Gateway batch payment, shaped as Circle's seller middleware
 *  advertises it: the batch marker is extra.name === "GatewayWalletBatched". */
const GATEWAY_REQUIREMENTS = {
  scheme: "exact",
  network: "eip155:5042002",
  asset: "0x3600000000000000000000000000000000000000",
  amount: "1000",
  payTo: "0x1111111111111111111111111111111111111111",
  maxTimeoutSeconds: 604900,
  extra: {
    name: "GatewayWalletBatched",
    version: "1",
    verifyingContract: "0x2222222222222222222222222222222222222222",
  },
} as unknown as PaymentRequirements;

const STELLAR_REQUIREMENTS = {
  scheme: "exact",
  network: "stellar:testnet",
  asset: "CBIN4HTPJM2QLJ32DTRO6OCLIMM7TR7D74JDIPVQYLNYGL7SBWOXH5ND",
  amount: "1000000",
  payTo: "GAN5MFH3GGAWH2UTO5DDOMDRQK6E32CE2GPAMPQT6KEHEPNHVBKJEF6A",
  maxTimeoutSeconds: 60,
  extra: {},
} as PaymentRequirements;

const EVM_PAYLOAD = { x402Version: 2, payload: { signature: "0xabc", authorization: { from: "0xbuyer" } } };

function fakeClient(over: Partial<GatewayClientLike> = {}): GatewayClientLike & {
  verify: ReturnType<typeof vi.fn>;
  settle: ReturnType<typeof vi.fn>;
  getSupported: ReturnType<typeof vi.fn>;
} {
  return {
    verify: vi.fn(async () => ({ isValid: true, payer: "0xbuyer" })),
    settle: vi.fn(async () => ({
      success: true,
      transaction: "gateway-batch-ref-1",
      network: "eip155:5042002",
      payer: "0xbuyer",
    })),
    getSupported: vi.fn(async () => ({
      kinds: [
        {
          x402Version: 2,
          scheme: "exact",
          network: "eip155:5042002",
          extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x2222" },
        },
      ],
      extensions: [],
      signers: {},
    })),
    ...over,
  } as never;
}

async function serverWith(client: GatewayClientLike | undefined) {
  const catalog = await BazaarCatalog.create();
  const gateway = client ? createGatewayProvider({ url: "https://gateway.test", client }) : undefined;
  const app = await buildServer(
    buildFacilitator(testConfig),
    catalog,
    undefined,
    undefined,
    {},
    undefined,
    "stellar:testnet",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    gateway,
  );
  await app.ready();
  return app;
}

describe("Circle Gateway routing (enabled)", () => {
  const client = fakeClient();
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    app = await serverWith(client);
  });
  afterAll(async () => {
    await app.close();
  });

  it("routes a Gateway batch payment's /verify to Circle, not the Stellar XDR check", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/verify",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ isValid: true, payer: "0xbuyer" });
    expect(client.verify).toHaveBeenCalledTimes(1);
  });

  it("routes a Gateway batch payment's /settle to Circle and returns its result", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, transaction: "gateway-batch-ref-1", network: "eip155:5042002" });
    expect(client.settle).toHaveBeenCalledTimes(1);
  });

  it("leaves Stellar payments on the Stellar pipeline, never calling Gateway", async () => {
    const verifyCalls = client.verify.mock.calls.length;
    const settleCalls = client.settle.mock.calls.length;
    const res = await app.inject({
      method: "POST",
      url: "/verify",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: STELLAR_REQUIREMENTS },
    });
    // Existing behaviour for a non-Stellar-XDR payload: rejected by the Stellar path.
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ isValid: false, invalidReason: "invalid_payload" });
    expect(client.verify.mock.calls.length).toBe(verifyCalls);
    expect(client.settle.mock.calls.length).toBe(settleCalls);
  });

  it("merges Gateway's kinds into /supported alongside the Stellar kinds", async () => {
    const res = await app.inject({ method: "GET", url: "/supported" });
    expect(res.statusCode).toBe(200);
    const networks = (res.json().kinds as Array<{ network: string }>).map((k) => k.network);
    expect(networks).toContain("stellar:testnet");
    expect(networks).toContain("eip155:5042002");
  });
});

describe("Circle Gateway failure handling", () => {
  it("returns 502 gateway_unavailable when Gateway verify throws", async () => {
    const app = await serverWith(fakeClient({ verify: vi.fn(async () => { throw new Error("boom"); }) }));
    const res = await app.inject({
      method: "POST",
      url: "/verify",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ isValid: false, invalidReason: "gateway_unavailable" });
    await app.close();
  });

  it("returns 502 gateway_unavailable when Gateway settle throws", async () => {
    const app = await serverWith(fakeClient({ settle: vi.fn(async () => { throw new Error("boom"); }) }));
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ success: false, errorReason: "gateway_unavailable" });
    await app.close();
  });

  it("passes a Gateway-reported settle failure through unchanged", async () => {
    const failure = { success: false, transaction: "", network: "eip155:5042002", errorReason: "insufficient_balance" };
    const app = await serverWith(fakeClient({ settle: vi.fn(async () => failure as never) }));
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.json()).toMatchObject(failure);
    await app.close();
  });

  it("still serves the Stellar kinds when Gateway's /supported is unreachable", async () => {
    const app = await serverWith(fakeClient({ getSupported: vi.fn(async () => { throw new Error("down"); }) }));
    const res = await app.inject({ method: "GET", url: "/supported" });
    expect(res.statusCode).toBe(200);
    const networks = (res.json().kinds as Array<{ network: string }>).map((k) => k.network);
    expect(networks).toContain("stellar:testnet");
    expect(networks).not.toContain("eip155:5042002");
    await app.close();
  });
});

describe("Circle Gateway routing (disabled)", () => {
  it("is fully inert with no provider: a Gateway-shaped request takes the unchanged Stellar path", async () => {
    const app = await serverWith(undefined);
    const res = await app.inject({
      method: "POST",
      url: "/verify",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ invalidReason: "invalid_payload" });
    const supported = await app.inject({ method: "GET", url: "/supported" });
    const networks = (supported.json().kinds as Array<{ network: string }>).map((k) => k.network);
    expect(networks).not.toContain("eip155:5042002");
    await app.close();
  });
});

describe("mergeSupported", () => {
  it("drops a duplicate kind, keeping the first (Stellar wins a collision)", () => {
    const base = { kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet" }], extensions: ["bazaar"], signers: { "stellar:*": ["GA"] } };
    const gw = { kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { x: 1 } }], extensions: ["bazaar", "gw"], signers: { "stellar:*": ["GA", "GB"], "eip155:*": ["0x1"] } };
    const merged = mergeSupported(base, gw);
    expect(merged.kinds).toHaveLength(1);
    expect(merged.kinds[0]).not.toHaveProperty("extra");
    expect(merged.extensions).toEqual(["bazaar", "gw"]);
    expect(merged.signers).toEqual({ "stellar:*": ["GA", "GB"], "eip155:*": ["0x1"] });
  });
});

describe("GATEWAY_FACILITATOR_URL config", () => {
  const base = {
    SPONSOR_SECRET_KEY: "SBJP6HHFTABK2GXVVFAKY6C4B7DDNB5PIEQXKUNL2ZAOBPWFOUOSTLVNMA",
    CHANNEL_ACCOUNT_SECRET_KEYS: fakeChannelAccountSecretKeys().join(","),
  };

  it("is undefined (Gateway off) when unset or empty", () => {
    expect(loadConfig(base).gatewayUrl).toBeUndefined();
    expect(loadConfig({ ...base, GATEWAY_FACILITATOR_URL: "" }).gatewayUrl).toBeUndefined();
  });

  it("accepts an https URL and strips a trailing slash", () => {
    expect(loadConfig({ ...base, GATEWAY_FACILITATOR_URL: "https://gateway-api-testnet.circle.com/" }).gatewayUrl).toBe(
      "https://gateway-api-testnet.circle.com",
    );
  });

  it("fails the boot on a non-https or malformed value", () => {
    expect(() => loadConfig({ ...base, GATEWAY_FACILITATOR_URL: "http://gateway.example" })).toThrow(/must be https/);
    expect(() => loadConfig({ ...base, GATEWAY_FACILITATOR_URL: "not a url" })).toThrow(/not a valid URL/);
  });
});
