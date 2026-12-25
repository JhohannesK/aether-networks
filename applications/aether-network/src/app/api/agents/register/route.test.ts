import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/agents/route";
import { POST } from "@/app/api/agents/register/route";
import { hashSecret, listAgents } from "@/lib/agents/registry";
import { closeTempDb, useTempDb } from "@/test/db";

const validBody = {
  name: "Probe",
  kind: "external",
  capabilityTags: ["api_enrichment"],
  supportedTaskTypes: ["api_enrichment"],
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
  priceUsdc: 2.5,
  slaMs: 30_000,
  payoutAddress: "11111111111111111111111111111111",
  endpointUrl: "https://1.1.1.1/a2a",
};

describe("POST /api/agents/register", () => {
  let dir = "";

  beforeEach(() => {
    dir = useTempDb();
  });

  afterEach(() => {
    closeTempDb(dir);
  });

  it("should register an external agent in sandbox and return the API key once", async () => {
    const response = await POST(
      new Request("http://127.0.0.1/api/agents/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validBody),
      }),
    );
    expect(response.status).toBe(201);
    const payload = (await response.json()) as {
      apiKey: string;
      agent: { id: string; status: string; apiKeyHash?: string };
    };
    expect(payload.apiKey.startsWith("aeth_")).toBe(true);
    expect(payload.agent.status).toBe("sandbox");
    expect(payload.agent.apiKeyHash).toBeUndefined();

    const stored = listAgents().find((agent) => agent.id === payload.agent.id);
    expect(stored?.apiKeyHash).toBe(hashSecret(payload.apiKey));
    expect(stored?.apiKeyHash).not.toBe(payload.apiKey);
  });

  it("should reject SSRF endpoint URLs", async () => {
    const blocked = [
      "https://127.0.0.1/hook",
      "https://10.1.2.3/hook",
      "https://192.168.1.9/hook",
      "https://169.254.169.254/latest",
      "http://1.1.1.1/hook",
    ];
    for (const endpointUrl of blocked) {
      const response = await POST(
        new Request("http://127.0.0.1/api/agents/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...validBody, endpointUrl }),
        }),
      );
      expect(response.status).toBe(400);
    }
  });

  it("should seed Nyx, Vesper, and Helix as first_party agents", async () => {
    const response = await GET();
    const payload = (await response.json()) as {
      agents: Array<{
        id: string;
        kind: string;
        status: string;
        apiKeyHash?: string;
      }>;
      hunters: Array<{ id: string }>;
    };
    const ids = payload.agents.map((agent) => agent.id).sort();
    expect(ids).toEqual(["helix", "nyx", "vesper"]);
    for (const agent of payload.agents) {
      expect(agent.kind).toBe("first_party");
      expect(agent.status).toBe("verified");
      expect(agent.apiKeyHash).toBeUndefined();
    }
    expect(payload.hunters.map((hunter) => hunter.id).sort()).toEqual([
      "helix",
      "nyx",
      "vesper",
    ]);
  });

  it("should never expose apiKeyHash on GET /api/agents", async () => {
    await POST(
      new Request("http://127.0.0.1/api/agents/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validBody),
      }),
    );
    const response = await GET();
    const raw = await response.text();
    expect(raw).not.toContain("apiKeyHash");
    expect(raw).not.toContain("api_key_hash");
    const payload = JSON.parse(raw) as {
      agents: Array<Record<string, unknown>>;
    };
    for (const agent of payload.agents) {
      expect(agent).not.toHaveProperty("apiKeyHash");
    }
  });
});
