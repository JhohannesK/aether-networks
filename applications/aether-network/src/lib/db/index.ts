import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { config } from "@/lib/config";
import * as schema from "@/lib/db/schema";

type Db = BetterSQLite3Database<typeof schema>;

const globalForDb = globalThis as unknown as {
  aetherSqlite?: Database.Database;
  aetherDrizzle?: Db;
  aetherDbPath?: string;
};

type ColumnInfo = {
  name: string;
  notnull: number;
};

function tableColumns(sqlite: Database.Database, table: string): ColumnInfo[] {
  return sqlite.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[];
}

function hasColumn(sqlite: Database.Database, table: string, column: string) {
  return tableColumns(sqlite, table).some((col) => col.name === column);
}

function addColumn(
  sqlite: Database.Database,
  table: string,
  column: string,
  ddl: string,
) {
  if (!hasColumn(sqlite, table, column)) {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

function migrateTasks(sqlite: Database.Database) {
  addColumn(sqlite, "tasks", "task_type", "task_type TEXT NOT NULL DEFAULT 'web_extraction'");
  addColumn(sqlite, "tasks", "input_json", "input_json TEXT");
  addColumn(sqlite, "tasks", "output_schema_json", "output_schema_json TEXT");
  addColumn(
    sqlite,
    "tasks",
    "verification_mode",
    "verification_mode TEXT NOT NULL DEFAULT 'replay'",
  );
  addColumn(
    sqlite,
    "tasks",
    "escrow_status",
    "escrow_status TEXT NOT NULL DEFAULT 'locked'",
  );
  addColumn(sqlite, "tasks", "dispute_deadline_at", "dispute_deadline_at INTEGER");
  addColumn(sqlite, "tasks", "parent_task_id", "parent_task_id TEXT");
  addColumn(sqlite, "tasks", "root_task_id", "root_task_id TEXT");
  addColumn(
    sqlite,
    "tasks",
    "delegation_depth",
    "delegation_depth INTEGER NOT NULL DEFAULT 0",
  );
  addColumn(
    sqlite,
    "tasks",
    "is_live_funded",
    "is_live_funded INTEGER NOT NULL DEFAULT 0",
  );

  const url = tableColumns(sqlite, "tasks").find((col) => col.name === "url");
  if (!url?.notnull) return;

  sqlite.exec(`
    CREATE TABLE tasks_new (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT,
      bounty_usdc REAL NOT NULL,
      status TEXT NOT NULL,
      poster_wallet TEXT,
      hunter_id TEXT,
      result_json TEXT,
      session_id TEXT,
      opportunity_id TEXT,
      task_type TEXT NOT NULL DEFAULT 'web_extraction',
      input_json TEXT,
      output_schema_json TEXT,
      verification_mode TEXT NOT NULL DEFAULT 'replay',
      escrow_status TEXT NOT NULL DEFAULT 'pending',
      dispute_deadline_at INTEGER,
      parent_task_id TEXT,
      root_task_id TEXT,
      delegation_depth INTEGER NOT NULL DEFAULT 0,
      is_live_funded INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO tasks_new (
      id, title, url, bounty_usdc, status, poster_wallet, hunter_id, result_json,
      session_id, opportunity_id, task_type, input_json, output_schema_json,
      verification_mode, escrow_status, dispute_deadline_at, parent_task_id,
      root_task_id, delegation_depth, is_live_funded, created_at, updated_at
    )
    SELECT
      id, title, url, bounty_usdc, status, poster_wallet, hunter_id, result_json,
      session_id, opportunity_id, task_type, input_json, output_schema_json,
      verification_mode, escrow_status, dispute_deadline_at, parent_task_id,
      root_task_id, delegation_depth, is_live_funded, created_at, updated_at
    FROM tasks;
    DROP TABLE tasks;
    ALTER TABLE tasks_new RENAME TO tasks;
  `);
}

function migrateHuntersToAgents(sqlite: Database.Database) {
  const hunterTable = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hunters'",
    )
    .get() as { name: string } | undefined;
  if (!hunterTable) return;

  const now = Date.now();
  sqlite
    .prepare(
      `
      INSERT OR IGNORE INTO agents (
        id, name, kind, capability_tags_json, supported_task_types_json,
        input_schema_json, output_schema_json, price_usdc, sla_ms, payout_address,
        endpoint_url, status, api_key_hash, field, source, role, runtime_status,
        profile_id, proxy_session, wallet_id, last_seen_at, deliveries,
        pass_rate, p95_latency_ms, timeout_rate, dispute_loss_rate,
        created_at, updated_at
      )
      SELECT
        id,
        name,
        'first_party',
        '[]',
        '["web_extraction"]',
        '{}',
        '{}',
        0,
        60000,
        NULL,
        NULL,
        'verified',
        NULL,
        field,
        source,
        role,
        status,
        profile_id,
        proxy_session,
        wallet_id,
        last_seen_at,
        deliveries,
        NULL,
        NULL,
        NULL,
        NULL,
        ?,
        ?
      FROM hunters
    `,
    )
    .run(now, now);
}

function migrate(sqlite: Database.Database) {
  migrateTasks(sqlite);
  sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS ledger_task_type_uidx
      ON ledger(task_id, type)
      WHERE task_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS task_attempts_task_number_uidx
      ON task_attempts(task_id, attempt_number);
    CREATE UNIQUE INDEX IF NOT EXISTS task_attempts_idempotency_uidx
      ON task_attempts(id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  `);
  migrateHuntersToAgents(sqlite);
}

function openSqlite() {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const sqlite = new Database(config.dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS hunters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      field TEXT NOT NULL,
      source TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL,
      profile_id TEXT,
      proxy_session TEXT NOT NULL,
      wallet_id TEXT NOT NULL,
      last_seen_at INTEGER,
      deliveries INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      capability_tags_json TEXT NOT NULL,
      supported_task_types_json TEXT NOT NULL,
      input_schema_json TEXT NOT NULL,
      output_schema_json TEXT NOT NULL,
      price_usdc REAL NOT NULL,
      sla_ms INTEGER NOT NULL,
      payout_address TEXT,
      endpoint_url TEXT,
      status TEXT NOT NULL,
      api_key_hash TEXT,
      field TEXT,
      source TEXT,
      role TEXT,
      runtime_status TEXT,
      profile_id TEXT,
      proxy_session TEXT,
      wallet_id TEXT,
      last_seen_at INTEGER,
      deliveries INTEGER NOT NULL DEFAULT 0,
      pass_rate REAL,
      p95_latency_ms INTEGER,
      timeout_rate REAL,
      dispute_loss_rate REAL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wallets (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      owner_id TEXT,
      pubkey TEXT NOT NULL,
      secret TEXT NOT NULL,
      solari_credits REAL NOT NULL DEFAULT 0,
      withdrawable REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS opportunities (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      hunter_id TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      score REAL NOT NULL,
      reasons_json TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      session_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT,
      bounty_usdc REAL NOT NULL,
      status TEXT NOT NULL,
      poster_wallet TEXT,
      hunter_id TEXT,
      result_json TEXT,
      session_id TEXT,
      opportunity_id TEXT,
      task_type TEXT NOT NULL DEFAULT 'web_extraction',
      input_json TEXT,
      output_schema_json TEXT,
      verification_mode TEXT NOT NULL DEFAULT 'replay',
      escrow_status TEXT NOT NULL DEFAULT 'pending',
      dispute_deadline_at INTEGER,
      parent_task_id TEXT,
      root_task_id TEXT,
      delegation_depth INTEGER NOT NULL DEFAULT 0,
      is_live_funded INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_attempts (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL,
      status TEXT NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      ack_deadline_at INTEGER NOT NULL,
      submission_token_hash TEXT,
      idempotency_key TEXT,
      result_json TEXT,
      artifact_url TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      solari_session_id TEXT,
      hunter_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      mode TEXT NOT NULL,
      replay_url TEXT,
      title TEXT NOT NULL,
      timeline_json TEXT NOT NULL,
      html_excerpt TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS ledger (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      amount REAL NOT NULL,
      from_wallet TEXT,
      to_wallet TEXT,
      task_id TEXT,
      simulated INTEGER NOT NULL,
      tx_sig TEXT,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      payload_json TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  migrate(sqlite);
  return sqlite;
}

export function getSqlite() {
  if (!globalForDb.aetherSqlite || globalForDb.aetherDbPath !== config.dbPath) {
    if (globalForDb.aetherSqlite) {
      globalForDb.aetherSqlite.close();
    }
    globalForDb.aetherSqlite = openSqlite();
    globalForDb.aetherDrizzle = undefined;
    globalForDb.aetherDbPath = config.dbPath;
  }
  return globalForDb.aetherSqlite;
}

export function getDb() {
  if (!globalForDb.aetherDrizzle || globalForDb.aetherDbPath !== config.dbPath) {
    globalForDb.aetherDrizzle = drizzle(getSqlite(), { schema });
  }
  return globalForDb.aetherDrizzle;
}

export function withTransaction<T>(fn: () => T): T {
  return getSqlite().transaction(fn)();
}

export function resetDbForTests() {
  if (globalForDb.aetherSqlite) {
    globalForDb.aetherSqlite.close();
  }
  globalForDb.aetherSqlite = undefined;
  globalForDb.aetherDrizzle = undefined;
  globalForDb.aetherDbPath = undefined;
}

export { schema };
