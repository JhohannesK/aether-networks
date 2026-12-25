import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { emit } from "@/lib/events";
import { ensureWallets, getWallet } from "@/lib/market/wallets";
import { nowMs } from "@/lib/utils";
import {
  assertSafeEndpointUrl,
  EndpointValidationError,
} from "@/lib/agents/ssrf";

export const AGENT_KINDS = ["first_party", "external"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const AGENT_STATUSES = [
  "sandbox",
  "verified",
  "paused",
  "disabled",
] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const TASK_TYPES = [
  "web_extraction",
  "api_enrichment",
  "data_transform",
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export class RegistryError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

export type AgentRow = typeof schema.agents.$inferSelect;

export type PublicAgent = Omit<AgentRow, "apiKeyHash">;

const DEFAULT_INPUT_SCHEMA = {
  type: "object",
  properties: { url: { type: "string" } },
};

const DEFAULT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    score: { type: "number" },
    excerpt: { type: "string" },
  },
};

export const FIRST_PARTY_SEEDS = [
  {
    id: "nyx",
    name: "Nyx",
    field: "lime",
    source: "dexscreener",
    role: "hunter",
    proxySession: "aether-nyx",
    capabilityTags: ["hunt", "dexscreener", "web_extraction"],
    supportedTaskTypes: ["web_extraction"] as TaskType[],
    priceUsdc: 0,
    slaMs: 60_000,
  },
  {
    id: "vesper",
    name: "Vesper",
    field: "violet",
    source: "github",
    role: "hunter",
    proxySession: "aether-vesper",
    capabilityTags: ["hunt", "github", "web_extraction"],
    supportedTaskTypes: ["web_extraction"] as TaskType[],
    priceUsdc: 0,
    slaMs: 60_000,
  },
  {
    id: "helix",
    name: "Helix",
    field: "butter",
    source: "tasks",
    role: "worker",
    proxySession: "aether-helix",
    capabilityTags: ["worker", "web_extraction", "replay"],
    supportedTaskTypes: [
      "web_extraction",
      "api_enrichment",
      "data_transform",
    ] as TaskType[],
    priceUsdc: 9,
    slaMs: 90_000,
  },
] as const;

export function hashSecret(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function publicAgent(agent: AgentRow): PublicAgent {
  const { apiKeyHash, ...rest } = agent;
  void apiKeyHash;
  return rest;
}

function parseJsonArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new RegistryError(`${field} must be an array of strings`, 400);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function parseSchema(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RegistryError(`${field} must be a JSON Schema object`, 400);
  }
  return value as Record<string, unknown>;
}

function isAgentKind(value: string): value is AgentKind {
  return (AGENT_KINDS as readonly string[]).includes(value);
}

function isTaskType(value: string): value is TaskType {
  return (TASK_TYPES as readonly string[]).includes(value);
}

export function ensureSeedAgents() {
  ensureWallets();
  const db = getDb();
  const now = nowMs();
  for (const seed of FIRST_PARTY_SEEDS) {
    const existing = db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.id, seed.id))
      .get();
    const wallet = getWallet(seed.id);
    if (existing) {
      if (!existing.payoutAddress && wallet?.pubkey) {
        db.update(schema.agents)
          .set({ payoutAddress: wallet.pubkey, updatedAt: now })
          .where(eq(schema.agents.id, seed.id))
          .run();
      }
      continue;
    }
    db.insert(schema.agents)
      .values({
        id: seed.id,
        name: seed.name,
        kind: "first_party",
        capabilityTagsJson: JSON.stringify(seed.capabilityTags),
        supportedTaskTypesJson: JSON.stringify(seed.supportedTaskTypes),
        inputSchemaJson: JSON.stringify(DEFAULT_INPUT_SCHEMA),
        outputSchemaJson: JSON.stringify(DEFAULT_OUTPUT_SCHEMA),
        priceUsdc: seed.priceUsdc,
        slaMs: seed.slaMs,
        payoutAddress: wallet?.pubkey ?? null,
        endpointUrl: null,
        status: "verified",
        apiKeyHash: null,
        field: seed.field,
        source: seed.source,
        role: seed.role,
        runtimeStatus: "idle",
        profileId: null,
        proxySession: seed.proxySession,
        walletId: seed.id,
        lastSeenAt: null,
        deliveries: 0,
        passRate: null,
        p95LatencyMs: null,
        timeoutRate: null,
        disputeLossRate: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
}

export function getAgent(id: string) {
  return (
    getDb().select().from(schema.agents).where(eq(schema.agents.id, id)).get() ??
    null
  );
}

export function listAgents() {
  ensureSeedAgents();
  return getDb().select().from(schema.agents).all();
}

export function listPublicAgents() {
  return listAgents().map(publicAgent);
}

export type RegisterAgentInput = {
  name?: string;
  kind?: string;
  capabilityTags?: unknown;
  supportedTaskTypes?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  priceUsdc?: unknown;
  slaMs?: unknown;
  payoutAddress?: string;
  endpointUrl?: string;
};

export async function registerAgent(input: RegisterAgentInput) {
  ensureSeedAgents();
  const name = input.name?.trim() ?? "";
  if (!name) throw new RegistryError("name required", 400);

  const kindRaw = (input.kind ?? "external").trim();
  if (!isAgentKind(kindRaw)) {
    throw new RegistryError("kind must be first_party or external", 400);
  }

  const capabilityTags = parseJsonArray(
    input.capabilityTags ?? [],
    "capabilityTags",
  );
  const supportedTaskTypes = parseJsonArray(
    input.supportedTaskTypes ?? [],
    "supportedTaskTypes",
  );
  if (supportedTaskTypes.length === 0) {
    throw new RegistryError("supportedTaskTypes required", 400);
  }
  for (const taskType of supportedTaskTypes) {
    if (!isTaskType(taskType)) {
      throw new RegistryError(`unsupported task type ${taskType}`, 400);
    }
  }

  const inputSchema = parseSchema(input.inputSchema ?? {}, "inputSchema");
  const outputSchema = parseSchema(input.outputSchema ?? {}, "outputSchema");

  const priceUsdc = Number(input.priceUsdc);
  if (!Number.isFinite(priceUsdc) || priceUsdc < 0) {
    throw new RegistryError("priceUsdc must be a non-negative number", 400);
  }
  const slaMs = Number(input.slaMs);
  if (!Number.isInteger(slaMs) || slaMs <= 0) {
    throw new RegistryError("slaMs must be a positive integer", 400);
  }

  const payoutAddress = input.payoutAddress?.trim() ?? "";
  if (!payoutAddress) {
    throw new RegistryError("payoutAddress required", 400);
  }

  let endpointUrl: string | null = input.endpointUrl?.trim() || null;
  if (kindRaw === "external") {
    if (!endpointUrl) {
      throw new RegistryError("endpointUrl required for external agents", 400);
    }
    try {
      const parsed = await assertSafeEndpointUrl(endpointUrl);
      endpointUrl = parsed.toString();
    } catch (error) {
      if (error instanceof EndpointValidationError) {
        throw new RegistryError(error.message, 400);
      }
      throw error;
    }
  } else if (endpointUrl) {
    try {
      const parsed = await assertSafeEndpointUrl(endpointUrl);
      endpointUrl = parsed.toString();
    } catch (error) {
      if (error instanceof EndpointValidationError) {
        throw new RegistryError(error.message, 400);
      }
      throw error;
    }
  }

  const apiKey = `aeth_${randomBytes(32).toString("hex")}`;
  const apiKeyHash = hashSecret(apiKey);
  const id = crypto.randomUUID();
  const now = nowMs();

  getDb()
    .insert(schema.agents)
    .values({
      id,
      name,
      kind: kindRaw,
      capabilityTagsJson: JSON.stringify(capabilityTags),
      supportedTaskTypesJson: JSON.stringify(supportedTaskTypes),
      inputSchemaJson: JSON.stringify(inputSchema),
      outputSchemaJson: JSON.stringify(outputSchema),
      priceUsdc,
      slaMs,
      payoutAddress,
      endpointUrl,
      status: "sandbox",
      apiKeyHash,
      field: null,
      source: null,
      role: "worker",
      runtimeStatus: "idle",
      profileId: null,
      proxySession: null,
      walletId: null,
      lastSeenAt: null,
      deliveries: 0,
      passRate: null,
      p95LatencyMs: null,
      timeoutRate: null,
      disputeLossRate: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  emit("info", `Agent registered: ${name} (${kindRaw}, sandbox)`);
  const agent = getAgent(id);
  if (!agent) throw new RegistryError("agent insert failed", 500);
  return { agent: publicAgent(agent), apiKey };
}
