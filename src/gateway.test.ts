import { Keypair } from "@stellar/stellar-sdk";
import type { PaymentRequirements } from "@x402/core/types";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CIRCLE_BATCHING_NAME, isBatchPayment } from "@circle-fin/x402-batching";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { KillSwitch } from "./admin.js";
import { BazaarCatalog } from "./catalog.js";
import { loadConfig } from "./config.js";
import { buildFacilitator } from "./facilitator.js";
import { createGatewayProvider } from "./gateway.js";
import { GATEWAY_BATCH_NAME, isGatewayBatchPayment, mergeSupported, type GatewayClientLike } from "./gatewayCore.js";
import { buildServer, type AdminOptions } from "./server.js";
import { tmpStore } from "./store.testkit.js";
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

async function serverWith(
  client: GatewayClientLike | undefined,
  opts: { admin?: AdminOptions; timeoutMs?: number; url?: string; catalog?: BazaarCatalog } = {},
) {
  const catalog = opts.catalog ?? (await BazaarCatalog.create());
  const gateway = client || opts.url
    ? createGatewayProvider({
        url: opts.url ?? "https://gateway.test",
        ...(client ? { client } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      })
    : undefined;
  const app = await buildServer(
    buildFacilitator(testConfig),
    catalog,
    undefined,
    undefined,
    {},
    undefined,
    "stellar:testnet",
    undefined,
    opts.admin,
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

describe("Circle Gateway: operator kill switch", () => {
  async function killableServer(enabled: boolean) {
    const { store } = tmpStore();
    await BazaarCatalog.create(store); // runs the store migrations (kill_switch table)
    const killSwitch = await KillSwitch.hydrate(store, enabled);
    const admin: AdminOptions = { adminSecret: "a-real-admin-secret-32-chars-long", killSwitch, store };
    const client = fakeClient();
    const app = await serverWith(client, { admin });
    return { app, client };
  }

  it("refuses a Gateway settle with 503 service_paused and never calls Circle when the switch is on", async () => {
    const { app, client } = await killableServer(true);
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "service_paused" });
    expect(client.settle).not.toHaveBeenCalled();
    await app.close();
  });

  it("settles a Gateway payment normally when the switch is off", async () => {
    const { app, client } = await killableServer(false);
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(200);
    expect(client.settle).toHaveBeenCalledTimes(1);
    await app.close();
  });
});

describe("Circle Gateway: timeouts", () => {
  const never = () => new Promise<never>(() => {});

  it("returns 502 gateway_timeout when Gateway settle hangs", async () => {
    const app = await serverWith(fakeClient({ settle: vi.fn(never) }), { timeoutMs: 25 });
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ success: false, errorReason: "gateway_timeout" });
    await app.close();
  });

  it("returns 502 gateway_timeout when Gateway verify hangs", async () => {
    const app = await serverWith(fakeClient({ verify: vi.fn(never) }), { timeoutMs: 25 });
    const res = await app.inject({
      method: "POST",
      url: "/verify",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ isValid: false, invalidReason: "gateway_timeout" });
    await app.close();
  });
});

describe("Circle Gateway: agreement with Circle's own batch detection", () => {
  it("uses the same marker string as the SDK", () => {
    expect(GATEWAY_BATCH_NAME).toBe(CIRCLE_BATCHING_NAME);
  });

  it.each([
    ["gateway batch", GATEWAY_REQUIREMENTS],
    ["stellar exact", STELLAR_REQUIREMENTS],
    ["no extra", { ...STELLAR_REQUIREMENTS, extra: undefined } as unknown as PaymentRequirements],
    ["other name", { ...STELLAR_REQUIREMENTS, extra: { name: "USDC" } } as unknown as PaymentRequirements],
  ])("agrees with the SDK's isBatchPayment on: %s", (_label, requirements) => {
    expect(isGatewayBatchPayment(requirements)).toBe(isBatchPayment(requirements as never));
  });
});

describe("Circle Gateway: the real Circle client against a local stub of Gateway's HTTP API", () => {
  type Seen = { method: string; url: string; contentType: string | undefined; body: unknown };
  let stub: Server;
  let baseUrl: string;
  const seen: Seen[] = [];
  let mode: "ok" | "broken" | "hang" = "ok";

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => resolve(data));
    });

  beforeAll(async () => {
    stub = createServer(async (req, res) => {
      const raw = req.method === "POST" ? await readBody(req) : "";
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        contentType: req.headers["content-type"],
        body: raw ? JSON.parse(raw) : undefined,
      });
      if (mode === "hang") return; // never answer
      if (mode === "broken") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("upstream exploded");
        return;
      }
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/x402/verify") {
        res.end(JSON.stringify({ isValid: true, payer: "0xbuyer" }));
      } else if (req.url === "/v1/x402/settle") {
        res.end(JSON.stringify({ success: true, transaction: "stub-batch-1", network: "eip155:5042002", payer: "0xbuyer" }));
      } else if (req.url === "/v1/x402/supported") {
        res.end(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:5042002", extra: { name: GATEWAY_BATCH_NAME, version: "1", verifyingContract: "0x2222" } }],
            extensions: [],
            signers: {},
          }),
        );
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    stub.closeAllConnections();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it("verify and settle reach Circle's /v1/x402 endpoints with the original payload and requirements", async () => {
    mode = "ok";
    seen.length = 0;
    const app = await serverWith(undefined, { url: baseUrl });
    const body = { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS };

    const verify = await app.inject({ method: "POST", url: "/verify", payload: body });
    expect(verify.json()).toEqual({ isValid: true, payer: "0xbuyer" });
    const settle = await app.inject({ method: "POST", url: "/settle", payload: body });
    expect(settle.json()).toMatchObject({ success: true, transaction: "stub-batch-1", network: "eip155:5042002" });

    const verifyReq = seen.find((r) => r.url === "/v1/x402/verify");
    const settleReq = seen.find((r) => r.url === "/v1/x402/settle");
    expect(verifyReq?.method).toBe("POST");
    expect(verifyReq?.contentType).toContain("application/json");
    expect(verifyReq?.body).toEqual(body);
    expect(settleReq?.body).toEqual(body);
    await app.close();
  });

  it("/supported merges the stub's kinds through the real client", async () => {
    mode = "ok";
    const app = await serverWith(undefined, { url: baseUrl });
    const res = await app.inject({ method: "GET", url: "/supported" });
    const networks = (res.json().kinds as Array<{ network: string }>).map((k) => k.network);
    expect(networks).toContain("stellar:testnet");
    expect(networks).toContain("eip155:5042002");
    await app.close();
  });

  it("a non-JSON upstream error becomes 502 gateway_unavailable, not a crash", async () => {
    mode = "broken";
    const app = await serverWith(undefined, { url: baseUrl });
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ success: false, errorReason: "gateway_unavailable" });
    await app.close();
  });

  it("an unresponsive upstream becomes 502 gateway_timeout through the real client", async () => {
    mode = "hang";
    const app = await serverWith(undefined, { url: baseUrl, timeoutMs: 50 });
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: EVM_PAYLOAD, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ success: false, errorReason: "gateway_timeout" });
    await app.close();
  });
});

describe("Circle Gateway: Bazaar listing (catalog-on-settle)", () => {
  function discoveryPayload() {
    const extensions = declareDiscoveryExtension({
      input: { city: "lagos" },
      inputSchema: { properties: { city: { type: "string" } }, required: ["city"] },
    }) as Record<string, { info: { input: Record<string, unknown> } }>;
    extensions.bazaar!.info.input.method = "GET";
    return {
      x402Version: 2,
      resource: {
        url: "https://api.example.com/weather?city=lagos",
        description: "Hourly weather data",
        mimeType: "application/json",
        serviceName: "WeatherSvc",
        tags: ["weather"],
      },
      accepted: GATEWAY_REQUIREMENTS,
      payload: EVM_PAYLOAD.payload,
      extensions,
    };
  }

  it("lists the resource in the Bazaar after Circle settles, with the Arc network and USDC asset", async () => {
    const catalog = await BazaarCatalog.create();
    const app = await serverWith(fakeClient(), { catalog });
    const res = await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: discoveryPayload(), paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true });
    expect(catalog.size).toBe(1);
    const item = catalog.list().items[0]!;
    expect(item.resource).toBe("https://api.example.com/weather");
    expect(item.accepts[0]).toMatchObject({
      network: "eip155:5042002",
      asset: GATEWAY_REQUIREMENTS.asset,
      payTo: GATEWAY_REQUIREMENTS.payTo,
    });
    // Same EXTENSION-RESPONSES header the Stellar path sets.
    expect(res.headers["extension-responses"]).toBeDefined();
    await app.close();
  });

  it("does not list anything when Circle reports the settle failed", async () => {
    const catalog = await BazaarCatalog.create();
    const failing = fakeClient({
      settle: vi.fn(async () => ({
        success: false,
        errorReason: "insufficient_balance",
        transaction: "",
        network: "eip155:5042002" as const,
      })),
    });
    const app = await serverWith(failing, { catalog });
    await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: discoveryPayload(), paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(catalog.size).toBe(0);
    await app.close();
  });

  it("does not list a payment that carries no discovery extension", async () => {
    const catalog = await BazaarCatalog.create();
    const app = await serverWith(fakeClient(), { catalog });
    await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: { ...discoveryPayload(), extensions: {} }, paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    expect(catalog.size).toBe(0);
    await app.close();
  });

  it("serves the listing back with network and asset filters, alongside nothing Stellar", async () => {
    const catalog = await BazaarCatalog.create();
    const app = await serverWith(fakeClient(), { catalog });
    await app.inject({
      method: "POST",
      url: "/settle",
      payload: { paymentPayload: discoveryPayload(), paymentRequirements: GATEWAY_REQUIREMENTS },
    });
    const hit = await app.inject({ method: "GET", url: "/discovery/resources?network=eip155:5042002" });
    expect(hit.statusCode).toBe(200);
    expect(JSON.stringify(hit.json())).toContain("api.example.com/weather");
    const miss = await app.inject({ method: "GET", url: "/discovery/resources?network=stellar:pubnet" });
    expect(JSON.stringify(miss.json())).not.toContain("api.example.com/weather");
    await app.close();
  });
});
