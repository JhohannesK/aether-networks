import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureHunters } from "@/lib/agents/hunters";
import { getDb, schema } from "@/lib/db";
import {
  ackAttempt,
  leaseAttempt,
  reclaimExpiredLeases,
  submitAttempt,
  verifyAttempt,
} from "@/lib/market/attempts";
import { createTask, getTask, publicTask } from "@/lib/market/tasks";
import { closeTempDb, useTempDb } from "@/test/db";

describe("task_attempts lifecycle", () => {
  let dir = "";

  beforeEach(() => {
    dir = useTempDb();
    ensureHunters();
  });

  afterEach(() => {
    closeTempDb(dir);
  });

  function postTask() {
    return createTask({
      title: "Extract pair",
      url: "https://dexscreener.com/solana/nyx",
      bountyUsdc: 10,
    })!;
  }

  it("should reclaim an expired lease and reopen the task", () => {
    const task = postTask();
    const leased = leaseAttempt({
      taskId: task.id,
      agentId: "helix",
    });
    getDb()
      .update(schema.taskAttempts)
      .set({ leaseExpiresAt: Date.now() - 10 })
      .where(eq(schema.taskAttempts.id, leased.attempt.id))
      .run();

    const reopened = reclaimExpiredLeases();
    expect(reopened).toContain(task.id);
    expect(getTask(task.id)?.status).toBe("open");
    const attempt = getDb()
      .select()
      .from(schema.taskAttempts)
      .where(eq(schema.taskAttempts.id, leased.attempt.id))
      .get();
    expect(attempt?.status).toBe("timed_out");
  });

  it("should reject a late callback after timeout", () => {
    const task = postTask();
    const leased = leaseAttempt({
      taskId: task.id,
      agentId: "helix",
    });
    ackAttempt(leased.attempt.id);
    getDb()
      .update(schema.taskAttempts)
      .set({ leaseExpiresAt: Date.now() - 10 })
      .where(eq(schema.taskAttempts.id, leased.attempt.id))
      .run();
    reclaimExpiredLeases();

    expect(() =>
      submitAttempt({
        attemptId: leased.attempt.id,
        idempotencyKey: "late-1",
        resultJson: JSON.stringify({ ok: true }),
        submissionToken: leased.submissionToken,
      }),
    ).toThrow(/lease expired|timed_out|late callback/);
  });

  it("should reject a late callback after reassignment", () => {
    const task = postTask();
    const first = leaseAttempt({
      taskId: task.id,
      agentId: "helix",
    });
    getDb()
      .update(schema.taskAttempts)
      .set({ leaseExpiresAt: Date.now() - 10 })
      .where(eq(schema.taskAttempts.id, first.attempt.id))
      .run();
    reclaimExpiredLeases();

    const second = leaseAttempt({ taskId: task.id, agentId: "helix" });
    expect(second.attempt.attemptNumber).toBe(2);

    expect(() =>
      submitAttempt({
        attemptId: first.attempt.id,
        idempotencyKey: "zombie",
        resultJson: JSON.stringify({ ok: true }),
      }),
    ).toThrow(/newer attempt|lease expired|timed_out|late callback/);
  });

  it("should reject duplicate (attemptId, idempotencyKey) submissions", () => {
    const task = postTask();
    const leased = leaseAttempt({ taskId: task.id, agentId: "helix" });
    ackAttempt(leased.attempt.id);
    submitAttempt({
      attemptId: leased.attempt.id,
      idempotencyKey: "once",
      resultJson: JSON.stringify({ score: 1 }),
      submissionToken: leased.submissionToken,
    });
    expect(() =>
      submitAttempt({
        attemptId: leased.attempt.id,
        idempotencyKey: "once",
        resultJson: JSON.stringify({ score: 1 }),
        submissionToken: leased.submissionToken,
      }),
    ).toThrow(/duplicate/);
  });

  it("should keep publicTask redaction after a verified result", () => {
    const task = postTask();
    const leased = leaseAttempt({ taskId: task.id, agentId: "helix" });
    ackAttempt(leased.attempt.id);
    submitAttempt({
      attemptId: leased.attempt.id,
      idempotencyKey: "verify-1",
      resultJson: JSON.stringify({ excerpt: "secret extract" }),
      submissionToken: leased.submissionToken,
    });
    verifyAttempt(leased.attempt.id);
    const stored = getTask(task.id)!;
    expect(stored.resultJson).toContain("secret extract");
    expect(publicTask(stored).resultJson).toBeNull();
  });
});
