import { desc, eq } from "drizzle-orm";
import { isLiveSolari } from "@/lib/config";
import { getDb, schema } from "@/lib/db";
import { emit } from "@/lib/events";
import { scoreHtmlOnce } from "@/lib/solari/sandbox";
import {
  launchHunter,
  persistProfile,
  replayUrlAfterClose,
} from "@/lib/solari/launch";
import {
  getSource,
  inferSource,
  withScores,
  type FoundOpportunity,
  type SourceId,
} from "@/lib/agents/sources";
import { ensureSeedAgents, FIRST_PARTY_SEEDS } from "@/lib/agents/registry";
import {
  ackAttempt,
  failAttempt,
  leaseAttempt,
  reclaimExpiredLeases,
  submitAttempt,
  verifyAttempt,
} from "@/lib/market/attempts";
import { ensureWallets } from "@/lib/market/wallets";
import { hostOf, humanExcerpt } from "@/lib/replay/surface";
import { nowMs } from "@/lib/utils";

export const HUNTER_DEFS = FIRST_PARTY_SEEDS;

export type HunterId = (typeof HUNTER_DEFS)[number]["id"];

export type HunterView = {
  id: string;
  name: string;
  field: string;
  source: string;
  role: string;
  status: string;
  profileId: string | null;
  proxySession: string;
  walletId: string;
  lastSeenAt: number | null;
  deliveries: number;
};

function toHunterView(agent: typeof schema.agents.$inferSelect): HunterView {
  return {
    id: agent.id,
    name: agent.name,
    field: agent.field ?? "lime",
    source: agent.source ?? "web",
    role: agent.role ?? "worker",
    status: agent.runtimeStatus ?? "idle",
    profileId: agent.profileId,
    proxySession: agent.proxySession ?? `aether-${agent.id}`,
    walletId: agent.walletId ?? agent.id,
    lastSeenAt: agent.lastSeenAt,
    deliveries: agent.deliveries,
  };
}

export function ensureHunters() {
  ensureWallets();
  ensureSeedAgents();
  seedFixtureFeed();
}

export function listHunters() {
  ensureHunters();
  return getDb()
    .select()
    .from(schema.agents)
    .all()
    .filter((agent) => agent.kind === "first_party")
    .map(toHunterView);
}

export function listOpportunities() {
  return getDb()
    .select()
    .from(schema.opportunities)
    .orderBy(desc(schema.opportunities.createdAt))
    .all();
}

export function listSessions() {
  return getDb()
    .select()
    .from(schema.sessions)
    .orderBy(desc(schema.sessions.startedAt))
    .all();
}

export function getSession(id: string) {
  return (
    getDb()
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, id))
      .get() ?? null
  );
}

function setHunter(id: string, status: string, patch: { profileId?: string | null } = {}) {
  getDb()
    .update(schema.agents)
    .set({
      runtimeStatus: status,
      lastSeenAt: nowMs(),
      updatedAt: nowMs(),
      ...patch,
    })
    .where(eq(schema.agents.id, id))
    .run();
}

export async function runHunt(hunterId: HunterId) {
  ensureHunters();
  const hunter = HUNTER_DEFS.find((item) => item.id === hunterId);
  if (!hunter || hunter.role !== "hunter") return [];

  setHunter(hunterId, "hunting");
  emit("info", `${hunter.name} is hunting ${hunter.source}`);

  const plugin = getSource(hunter.source as SourceId);
  if (!plugin.fetch) {
    setHunter(hunterId, "idle");
    return [];
  }
  const found = await plugin.fetch();

  const scored = withScores(found).sort((a, b) => b.scored.score - a.scored.score);
  const top = scored[0];
  if (!top) {
    setHunter(hunterId, "idle");
    return [];
  }

  const session = await captureSession({
    hunterId,
    kind: "hunt",
    title: `${hunter.name} · ${top.title}`,
    url: top.url,
    html: top.html,
    source: top.source,
  });

  const written = persistOpportunities(hunterId, scored, session.id);
  setHunter(hunterId, "idle", { profileId: session.profileId });
  emit("info", `${hunter.name} filed ${written} opportunities`);
  return written;
}

export async function runPaidTask(taskId: string) {
  ensureHunters();
  const db = getDb();
  reclaimExpiredLeases();
  const task = db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
  if (!task || task.status !== "open") return;

  if (!task.url) {
    throw new Error(`task ${taskId} has no url for web extraction`);
  }

  setHunter("helix", "working");
  const leased = leaseAttempt({ taskId, agentId: "helix" });
  ackAttempt(leased.attempt.id);
  emit("info", `Helix claimed ${task.title}`);

  try {
    const html = await fetchPageHtml(task.url);
    const source = inferSource(task.url);
    const session = await captureSession({
      hunterId: "helix",
      kind: "task",
      title: `Helix · ${task.title}`,
      url: task.url,
      html,
      source,
    });

    const { result, via } = await scoreHtmlOnce(html, source, task.url);
    const payload = {
      title: task.title,
      url: task.url,
      score: result.score,
      reasons: result.reasons,
      scoredVia: via,
      replayPath: `/watch/${session.id}`,
      excerpt: humanExcerpt(html, { url: task.url, reasons: result.reasons }),
    };

    submitAttempt({
      attemptId: leased.attempt.id,
      idempotencyKey: `helix:${taskId}:${leased.attempt.attemptNumber}`,
      resultJson: JSON.stringify(payload),
      artifactUrl: `/watch/${session.id}`,
      submissionToken: leased.submissionToken,
    });
    verifyAttempt(leased.attempt.id);

    db.update(schema.tasks)
      .set({
        sessionId: session.id,
        hunterId: "helix",
        updatedAt: nowMs(),
      })
      .where(eq(schema.tasks.id, taskId))
      .run();

    const helix = db.select().from(schema.agents).where(eq(schema.agents.id, "helix")).get();
    db.update(schema.agents)
      .set({
        runtimeStatus: "idle",
        lastSeenAt: nowMs(),
        deliveries: (helix?.deliveries ?? 0) + 1,
        updatedAt: nowMs(),
      })
      .where(eq(schema.agents.id, "helix"))
      .run();

    emit("info", `Helix completed ${task.title} · score ${result.score}`);
    return payload;
  } catch (error) {
    failAttempt(leased.attempt.id, String(error));
    setHunter("helix", "idle");
    emit("error", `Helix failed ${task.title}`);
    throw error;
  }
}

function persistOpportunities(
  hunterId: string,
  items: Array<FoundOpportunity & { scored: { score: number; reasons: string[] } }>,
  sessionId: string,
) {
  const db = getDb();
  let written = 0;
  for (const item of items.slice(0, 5)) {
    const exists = db
      .select()
      .from(schema.opportunities)
      .all()
      .some((row) => row.url === item.url);
    if (exists) continue;
    db.insert(schema.opportunities)
      .values({
        id: crypto.randomUUID(),
        source: item.source,
        hunterId,
        title: item.title,
        url: item.url,
        score: item.scored.score,
        reasonsJson: JSON.stringify(item.scored.reasons),
        rawJson: JSON.stringify(item.raw),
        sessionId,
        createdAt: nowMs(),
      })
      .run();
    written += 1;
  }
  return written;
}

async function fetchPageHtml(url: string) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "aether-network-mvp" },
    });
    const html = await res.text();
    return html.slice(0, 20_000);
  } catch {
    const host = hostOf(url);
    return `<html><title>${host}</title><body>Recorded surface ${url}</body></html>`;
  }
}

async function captureSession(input: {
  hunterId: string;
  kind: "hunt" | "task";
  title: string;
  url: string;
  html: string;
  source: SourceId;
}) {
  const id = crypto.randomUUID();
  const startedAt = nowMs();
  const mode = isLiveSolari() ? "live" : "mock";
  const timeline = [
    { t: 0, action: "launch", detail: `${mode} stealth session` },
    { t: 400, action: "goto", detail: input.url },
    { t: 1200, action: "extract", detail: "DOM + public APIs" },
    { t: 1800, action: "score", detail: "sandbox once, then local" },
    { t: 2200, action: "close", detail: "persist profile + recording" },
  ];

  let solariSessionId: string | null = null;
  let replayUrl: string | null = `/watch/${id}`;
  let profileId: string | null = null;
  let excerpt = input.html;

  if (isLiveSolari()) {
    try {
      const launched = await launchHunter({
        profileName: `aether-${input.hunterId}`,
        proxySession: `aether-${input.hunterId}`,
        recording: true,
      });
      profileId = launched.profile.id;
      const page = await launched.context.newPage();
      await page.goto(input.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      excerpt = (await page.content()).slice(0, 20_000);
      solariSessionId = launched.browser.id;
      await persistProfile(launched.solari, launched.profile.id, launched.context);
      await launched.browser.close();
      replayUrl =
        (await replayUrlAfterClose(launched.solari, launched.browser.id)) ??
        `/watch/${id}`;
      await launched.solari.close();
    } catch (error) {
      emit("warn", `Live Solari failed, using mock recording: ${String(error)}`);
    }
  }

  await scoreHtmlOnce(excerpt, input.source, input.url);

  getDb()
    .insert(schema.sessions)
    .values({
      id,
      solariSessionId,
      hunterId: input.hunterId,
      kind: input.kind,
      mode: solariSessionId ? "live" : "mock",
      replayUrl,
      title: input.title,
      timelineJson: JSON.stringify(timeline),
      htmlExcerpt: excerpt.slice(0, 4000),
      startedAt,
      endedAt: nowMs(),
    })
    .run();

  return { id, profileId, replayUrl };
}

function seedFixtureFeed() {
  const db = getDb();
  if (db.select().from(schema.opportunities).all().length > 0) return;
  const sessionId = crypto.randomUUID();
  db.insert(schema.sessions)
    .values({
      id: sessionId,
      solariSessionId: null,
      hunterId: "nyx",
      kind: "hunt",
      mode: "mock",
      replayUrl: `/watch/${sessionId}`,
      title: "Nyx · fixture warmup",
      timelineJson: JSON.stringify([
        { t: 0, action: "launch", detail: "mock stealth session" },
        { t: 800, action: "goto", detail: "https://dexscreener.com" },
        { t: 1400, action: "extract", detail: "fixture pairs until the worker hunts" },
      ]),
      htmlExcerpt:
        "<html><title>NYX/USDC</title><body>Solana pair NYX/USDC liquidity $42800</body></html>",
      startedAt: nowMs(),
      endedAt: nowMs(),
    })
    .run();
  const fixtures = [
    {
      hunterId: "nyx",
      source: "dexscreener",
      title: "NYX/USDC",
      url: "https://dexscreener.com/solana/fixture-nyx",
      score: 86,
      reasons: ["liquidity ≥ $10k", "pair younger than 90m", "Solana surface"],
    },
    {
      hunterId: "vesper",
      source: "github",
      title: "helix-labs/agent-market",
      url: "https://github.com/solari-sdk/solari-cookbook",
      score: 68,
      reasons: ["early signal on GitHub", "launch / market language"],
    },
  ];
  for (const item of fixtures) {
    db.insert(schema.opportunities)
      .values({
        id: crypto.randomUUID(),
        source: item.source,
        hunterId: item.hunterId,
        title: item.title,
        url: item.url,
        score: item.score,
        reasonsJson: JSON.stringify(item.reasons),
        rawJson: JSON.stringify({ fixture: true }),
        sessionId,
        createdAt: nowMs(),
      })
      .run();
  }
}
