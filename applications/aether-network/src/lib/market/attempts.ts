import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getAgent, hashSecret } from "@/lib/agents/registry";
import { getDb, schema, withTransaction } from "@/lib/db";
import { emit } from "@/lib/events";
import { nowMs } from "@/lib/utils";

export const ATTEMPT_STATUSES = [
  "dispatched",
  "acked",
  "submitted",
  "verified",
  "failed",
  "timed_out",
  "verification_error",
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

const ACTIVE_STATUSES: AttemptStatus[] = ["dispatched", "acked", "submitted"];
const RECLAIMABLE_STATUSES: AttemptStatus[] = ["dispatched", "acked"];

export class AttemptError extends Error {
  constructor(
    message: string,
    public status = 409,
  ) {
    super(message);
    this.name = "AttemptError";
  }
}

export type AttemptRow = typeof schema.taskAttempts.$inferSelect;

function isAttemptStatus(value: string): value is AttemptStatus {
  return (ATTEMPT_STATUSES as readonly string[]).includes(value);
}

function isActiveStatus(status: string) {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

function isReclaimableStatus(status: string) {
  return (RECLAIMABLE_STATUSES as readonly string[]).includes(status);
}

export function getAttempt(id: string) {
  return (
    getDb()
      .select()
      .from(schema.taskAttempts)
      .where(eq(schema.taskAttempts.id, id))
      .get() ?? null
  );
}

export function listAttempts(taskId: string) {
  return getDb()
    .select()
    .from(schema.taskAttempts)
    .where(eq(schema.taskAttempts.taskId, taskId))
    .orderBy(desc(schema.taskAttempts.attemptNumber))
    .all();
}

export function latestAttempt(taskId: string) {
  return listAttempts(taskId)[0] ?? null;
}

export function verifiedAttempt(taskId: string) {
  return (
    listAttempts(taskId).find((attempt) => attempt.status === "verified") ?? null
  );
}

function assertAttemptStatus(attempt: AttemptRow): AttemptStatus {
  if (!isAttemptStatus(attempt.status)) {
    throw new AttemptError(`unknown attempt status ${attempt.status}`, 500);
  }
  return attempt.status;
}

function assertLeaseOpen(attempt: AttemptRow, now = nowMs()) {
  if (attempt.leaseExpiresAt <= now) {
    throw new AttemptError("lease expired", 409);
  }
}

function assertLatestActive(attempt: AttemptRow) {
  const latest = latestAttempt(attempt.taskId);
  if (!latest || latest.id !== attempt.id) {
    throw new AttemptError("newer attempt is active for this task", 409);
  }
  if (!isActiveStatus(latest.status) && latest.status !== "submitted") {
    throw new AttemptError(`attempt is ${latest.status}`, 409);
  }
}

export function reclaimExpiredLeases(now = nowMs()) {
  const db = getDb();
  const expired = db
    .select()
    .from(schema.taskAttempts)
    .all()
    .filter(
      (attempt) =>
        isReclaimableStatus(attempt.status) && attempt.leaseExpiresAt <= now,
    );

  const reopened: string[] = [];
  for (const attempt of expired) {
    withTransaction(() => {
      const current = getAttempt(attempt.id);
      if (!current || !isReclaimableStatus(current.status)) return;
      if (current.leaseExpiresAt > now) return;
      db.update(schema.taskAttempts)
        .set({
          status: "timed_out",
          error: "lease expired",
          updatedAt: now,
        })
        .where(eq(schema.taskAttempts.id, current.id))
        .run();

      const latest = latestAttempt(current.taskId);
      if (latest && latest.id !== current.id && isActiveStatus(latest.status)) {
        return;
      }

      const task = db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, current.taskId))
        .get();
      if (!task) return;
      if (task.status === "complete" || task.escrowStatus === "released") return;
      if (task.escrowStatus === "refunded") return;

      db.update(schema.tasks)
        .set({
          status: "open",
          hunterId: null,
          updatedAt: now,
        })
        .where(eq(schema.tasks.id, current.taskId))
        .run();
      reopened.push(current.taskId);
    });
  }

  if (reopened.length > 0) {
    emit("warn", `Reclaimed ${reopened.length} expired task lease(s)`, {
      taskIds: reopened,
    });
  }
  return reopened;
}

export function leaseAttempt(input: {
  taskId: string;
  agentId: string;
  leaseMs?: number;
}) {
  reclaimExpiredLeases();
  const agent = getAgent(input.agentId);
  if (!agent) throw new AttemptError(`agent ${input.agentId} missing`, 404);
  if (agent.status !== "verified") {
    throw new AttemptError(
      `agent ${input.agentId} is ${agent.status}, not verified`,
      409,
    );
  }

  return withTransaction(() => {
    const db = getDb();
    const task = db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, input.taskId))
      .get();
    if (!task) throw new AttemptError(`task ${input.taskId} missing`, 404);
    if (task.status !== "open") {
      throw new AttemptError(`task ${input.taskId} is ${task.status}`, 409);
    }
    if (task.escrowStatus === "pending") {
      getDb()
        .update(schema.tasks)
        .set({ escrowStatus: "locked", updatedAt: nowMs() })
        .where(eq(schema.tasks.id, task.id))
        .run();
    } else if (task.escrowStatus !== "locked") {
      throw new AttemptError(
        `task ${input.taskId} escrow is ${task.escrowStatus}`,
        409,
      );
    }

    const previous = latestAttempt(task.id);
    if (previous && isActiveStatus(previous.status)) {
      throw new AttemptError("task already has an active attempt", 409);
    }

    const now = nowMs();
    const leaseMs = input.leaseMs ?? agent.slaMs;
    const submissionToken = `sub_${randomBytes(24).toString("hex")}`;
    const attemptNumber = (previous?.attemptNumber ?? 0) + 1;
    const id = crypto.randomUUID();

    db.insert(schema.taskAttempts)
      .values({
        id,
        taskId: task.id,
        agentId: agent.id,
        attemptNumber,
        status: "dispatched",
        leaseExpiresAt: now + leaseMs,
        ackDeadlineAt: now + Math.min(leaseMs, 15_000),
        submissionTokenHash: hashSecret(submissionToken),
        idempotencyKey: null,
        resultJson: null,
        artifactUrl: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    db.update(schema.tasks)
      .set({
        status: "claimed",
        hunterId: agent.id,
        updatedAt: now,
      })
      .where(eq(schema.tasks.id, task.id))
      .run();

    emit("info", `Dispatched attempt ${attemptNumber} for ${task.title}`, {
      taskId: task.id,
      attemptId: id,
      agentId: agent.id,
    });

    return { attempt: getAttempt(id)!, submissionToken };
  });
}

export function ackAttempt(attemptId: string) {
  reclaimExpiredLeases();
  return withTransaction(() => {
    const attempt = getAttempt(attemptId);
    if (!attempt) throw new AttemptError("attempt missing", 404);
    assertLeaseOpen(attempt);
    assertLatestActive(attempt);
    const status = assertAttemptStatus(attempt);
    switch (status) {
      case "acked":
        return attempt;
      case "dispatched":
        break;
      case "submitted":
      case "verified":
      case "failed":
      case "timed_out":
      case "verification_error":
        throw new AttemptError(`attempt is ${status}`, 409);
      default: {
        const _never: never = status;
        throw new AttemptError(`unhandled status ${_never}`, 500);
      }
    }

    const now = nowMs();
    getDb()
      .update(schema.taskAttempts)
      .set({ status: "acked", updatedAt: now })
      .where(eq(schema.taskAttempts.id, attemptId))
      .run();
    getDb()
      .update(schema.tasks)
      .set({ status: "running", updatedAt: now })
      .where(eq(schema.tasks.id, attempt.taskId))
      .run();
    return getAttempt(attemptId)!;
  });
}

export function submitAttempt(input: {
  attemptId: string;
  idempotencyKey: string;
  resultJson: string;
  artifactUrl?: string | null;
  submissionToken?: string;
}) {
  reclaimExpiredLeases();
  const key = input.idempotencyKey.trim();
  if (!key) throw new AttemptError("idempotencyKey required", 400);

  return withTransaction(() => {
    const attempt = getAttempt(input.attemptId);
    if (!attempt) throw new AttemptError("attempt missing", 404);

    if (attempt.idempotencyKey && attempt.idempotencyKey === key) {
      throw new AttemptError("duplicate (attemptId, idempotencyKey)", 409);
    }
    if (attempt.leaseExpiresAt <= nowMs() || attempt.status === "timed_out") {
      throw new AttemptError("late callback rejected: lease expired", 409);
    }
    assertLatestActive(attempt);

    const status = assertAttemptStatus(attempt);
    switch (status) {
      case "dispatched":
      case "acked":
        break;
      case "submitted":
      case "verified":
      case "failed":
      case "timed_out":
      case "verification_error":
        throw new AttemptError(`attempt is ${status}`, 409);
      default: {
        const _never: never = status;
        throw new AttemptError(`unhandled status ${_never}`, 500);
      }
    }

    if (input.submissionToken) {
      if (hashSecret(input.submissionToken) !== attempt.submissionTokenHash) {
        throw new AttemptError("invalid submission token", 401);
      }
    }

    const duplicate = getDb()
      .select()
      .from(schema.taskAttempts)
      .where(
        and(
          eq(schema.taskAttempts.id, input.attemptId),
          eq(schema.taskAttempts.idempotencyKey, key),
        ),
      )
      .get();
    if (duplicate) {
      throw new AttemptError("duplicate (attemptId, idempotencyKey)", 409);
    }

    const now = nowMs();
    getDb()
      .update(schema.taskAttempts)
      .set({
        status: "submitted",
        idempotencyKey: key,
        resultJson: input.resultJson,
        artifactUrl: input.artifactUrl ?? null,
        updatedAt: now,
      })
      .where(eq(schema.taskAttempts.id, input.attemptId))
      .run();

    return getAttempt(input.attemptId)!;
  });
}

export function verifyAttempt(attemptId: string) {
  return withTransaction(() => {
    const attempt = getAttempt(attemptId);
    if (!attempt) throw new AttemptError("attempt missing", 404);
    if (attempt.status === "verified") return attempt;
    if (attempt.leaseExpiresAt <= nowMs() && attempt.status !== "submitted") {
      throw new AttemptError("late callback rejected: lease expired", 409);
    }
    const latest = latestAttempt(attempt.taskId);
    if (!latest || latest.id !== attempt.id) {
      throw new AttemptError("newer attempt is active for this task", 409);
    }
    if (attempt.status !== "submitted") {
      throw new AttemptError(`attempt is ${attempt.status}, not submitted`, 409);
    }
    if (!attempt.resultJson) {
      getDb()
        .update(schema.taskAttempts)
        .set({
          status: "verification_error",
          error: "missing resultJson",
          updatedAt: nowMs(),
        })
        .where(eq(schema.taskAttempts.id, attemptId))
        .run();
      throw new AttemptError("verification_error: missing resultJson", 422);
    }

    const now = nowMs();
    getDb()
      .update(schema.taskAttempts)
      .set({ status: "verified", error: null, updatedAt: now })
      .where(eq(schema.taskAttempts.id, attemptId))
      .run();

    let sessionId: string | null = null;
    try {
      const parsed = JSON.parse(attempt.resultJson) as { replayPath?: string };
      if (parsed.replayPath?.startsWith("/watch/")) {
        sessionId = parsed.replayPath.slice("/watch/".length);
      }
    } catch {
      sessionId = null;
    }

    getDb()
      .update(schema.tasks)
      .set({
        status: "complete",
        resultJson: attempt.resultJson,
        sessionId,
        hunterId: attempt.agentId,
        updatedAt: now,
      })
      .where(eq(schema.tasks.id, attempt.taskId))
      .run();

    return getAttempt(attemptId)!;
  });
}

export function failAttempt(attemptId: string, error: string) {
  return withTransaction(() => {
    const attempt = getAttempt(attemptId);
    if (!attempt) throw new AttemptError("attempt missing", 404);
    if (
      attempt.status === "verified" ||
      attempt.status === "timed_out" ||
      attempt.status === "failed"
    ) {
      return attempt;
    }
    const now = nowMs();
    getDb()
      .update(schema.taskAttempts)
      .set({ status: "failed", error, updatedAt: now })
      .where(eq(schema.taskAttempts.id, attemptId))
      .run();
    getDb()
      .update(schema.tasks)
      .set({
        status: "failed",
        resultJson: JSON.stringify({ error }),
        updatedAt: now,
      })
      .where(eq(schema.tasks.id, attempt.taskId))
      .run();
    return getAttempt(attemptId)!;
  });
}
