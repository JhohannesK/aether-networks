import { integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const hunters = sqliteTable("hunters", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  field: text("field").notNull(),
  source: text("source").notNull(),
  role: text("role").notNull(),
  status: text("status").notNull(),
  profileId: text("profile_id"),
  proxySession: text("proxy_session").notNull(),
  walletId: text("wallet_id").notNull(),
  lastSeenAt: integer("last_seen_at"),
  deliveries: integer("deliveries").notNull().default(0),
});

export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  capabilityTagsJson: text("capability_tags_json").notNull(),
  supportedTaskTypesJson: text("supported_task_types_json").notNull(),
  inputSchemaJson: text("input_schema_json").notNull(),
  outputSchemaJson: text("output_schema_json").notNull(),
  priceUsdc: real("price_usdc").notNull(),
  slaMs: integer("sla_ms").notNull(),
  payoutAddress: text("payout_address"),
  endpointUrl: text("endpoint_url"),
  status: text("status").notNull(),
  apiKeyHash: text("api_key_hash"),
  field: text("field"),
  source: text("source"),
  role: text("role"),
  runtimeStatus: text("runtime_status"),
  profileId: text("profile_id"),
  proxySession: text("proxy_session"),
  walletId: text("wallet_id"),
  lastSeenAt: integer("last_seen_at"),
  deliveries: integer("deliveries").notNull().default(0),
  passRate: real("pass_rate"),
  p95LatencyMs: integer("p95_latency_ms"),
  timeoutRate: real("timeout_rate"),
  disputeLossRate: real("dispute_loss_rate"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const wallets = sqliteTable("wallets", {
  id: text("id").primaryKey(),
  role: text("role").notNull(),
  ownerId: text("owner_id"),
  pubkey: text("pubkey").notNull(),
  secret: text("secret").notNull(),
  solariCredits: real("solari_credits").notNull().default(0),
  withdrawable: real("withdrawable").notNull().default(0),
});

export const opportunities = sqliteTable("opportunities", {
  id: text("id").primaryKey(),
  source: text("source").notNull(),
  hunterId: text("hunter_id").notNull(),
  title: text("title").notNull(),
  url: text("url").notNull(),
  score: real("score").notNull(),
  reasonsJson: text("reasons_json").notNull(),
  rawJson: text("raw_json").notNull(),
  sessionId: text("session_id"),
  createdAt: integer("created_at").notNull(),
});

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  url: text("url"),
  bountyUsdc: real("bounty_usdc").notNull(),
  status: text("status").notNull(),
  posterWallet: text("poster_wallet"),
  hunterId: text("hunter_id"),
  resultJson: text("result_json"),
  sessionId: text("session_id"),
  opportunityId: text("opportunity_id"),
  taskType: text("task_type").notNull().default("web_extraction"),
  inputJson: text("input_json"),
  outputSchemaJson: text("output_schema_json"),
  verificationMode: text("verification_mode").notNull().default("replay"),
  escrowStatus: text("escrow_status").notNull().default("pending"),
  disputeDeadlineAt: integer("dispute_deadline_at"),
  parentTaskId: text("parent_task_id"),
  rootTaskId: text("root_task_id"),
  delegationDepth: integer("delegation_depth").notNull().default(0),
  isLiveFunded: integer("is_live_funded").notNull().default(0),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const taskAttempts = sqliteTable(
  "task_attempts",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    agentId: text("agent_id").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    status: text("status").notNull(),
    leaseExpiresAt: integer("lease_expires_at").notNull(),
    ackDeadlineAt: integer("ack_deadline_at").notNull(),
    submissionTokenHash: text("submission_token_hash"),
    idempotencyKey: text("idempotency_key"),
    resultJson: text("result_json"),
    artifactUrl: text("artifact_url"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("task_attempts_task_number_uidx").on(
      table.taskId,
      table.attemptNumber,
    ),
    uniqueIndex("task_attempts_idempotency_uidx")
      .on(table.id, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
  ],
);

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  solariSessionId: text("solari_session_id"),
  hunterId: text("hunter_id").notNull(),
  kind: text("kind").notNull(),
  mode: text("mode").notNull(),
  replayUrl: text("replay_url"),
  title: text("title").notNull(),
  timelineJson: text("timeline_json").notNull(),
  htmlExcerpt: text("html_excerpt"),
  startedAt: integer("started_at").notNull(),
  endedAt: integer("ended_at"),
});

export const ledger = sqliteTable(
  "ledger",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    amount: real("amount").notNull(),
    fromWallet: text("from_wallet"),
    toWallet: text("to_wallet"),
    taskId: text("task_id"),
    simulated: integer("simulated").notNull(),
    txSig: text("tx_sig"),
    note: text("note").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("ledger_task_type_uidx")
      .on(table.taskId, table.type)
      .where(sql`${table.taskId} is not null`),
  ],
);

export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  payloadJson: text("payload_json").notNull(),
  status: text("status").notNull(),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const events = sqliteTable("events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  level: text("level").notNull(),
  message: text("message").notNull(),
  payloadJson: text("payload_json"),
  createdAt: integer("created_at").notNull(),
});
