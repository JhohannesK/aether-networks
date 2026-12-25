import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureHunters } from "@/lib/agents/hunters";
import { getDb, getSqlite, schema } from "@/lib/db";
import {
  ackAttempt,
  leaseAttempt,
  submitAttempt,
  verifyAttempt,
} from "@/lib/market/attempts";
import { refundTask, settleTask } from "@/lib/market/settlement";
import { createTask, getTask } from "@/lib/market/tasks";
import { closeTempDb, useTempDb } from "@/test/db";

describe("fail-closed escrow settlement", () => {
  let dir = "";
  const previousRpc = process.env.SOLANA_RPC_URL;

  beforeEach(() => {
    dir = useTempDb();
    delete process.env.SOLANA_RPC_URL;
    ensureHunters();
  });

  afterEach(() => {
    if (previousRpc === undefined) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = previousRpc;
    closeTempDb(dir);
  });

  async function completeVerifiedTask(isLiveFunded = false) {
    const task = createTask({
      title: "Settle me",
      url: "https://example.com",
      bountyUsdc: 10,
      isLiveFunded,
    })!;
    const leased = leaseAttempt({ taskId: task.id, agentId: "helix" });
    ackAttempt(leased.attempt.id);
    submitAttempt({
      attemptId: leased.attempt.id,
      idempotencyKey: `settle-${task.id}`,
      resultJson: JSON.stringify({ excerpt: "ok" }),
      submissionToken: leased.submissionToken,
    });
    verifyAttempt(leased.attempt.id);
    return getTask(task.id)!;
  }

  it("should refuse settlement without a verified attempt", async () => {
    const task = createTask({
      title: "Unverified",
      url: "https://example.com",
      bountyUsdc: 10,
    })!;
    getDb()
      .update(schema.tasks)
      .set({ status: "complete", resultJson: JSON.stringify({ ok: true }) })
      .where(eq(schema.tasks.id, task.id))
      .run();
    await expect(settleTask(task.id)).rejects.toThrow(/verified attempt/);
    expect(getTask(task.id)?.escrowStatus).toBe("locked");
  });

  it("should settle a verified mock task once and stay idempotent", async () => {
    const task = await completeVerifiedTask(false);
    const first = await settleTask(task.id);
    const second = await settleTask(task.id);
    expect(first.payout).toBe(9);
    expect(second.payout).toBe(9);
    expect(getTask(task.id)?.escrowStatus).toBe("released");
    const payouts = getDb()
      .select()
      .from(schema.ledger)
      .all()
      .filter((row) => row.taskId === task.id && row.type === "payout");
    expect(payouts).toHaveLength(1);
    expect(payouts[0]?.simulated).toBe(1);
  });

  it("should enforce unique (task_id, type) ledger writes", async () => {
    const task = await completeVerifiedTask(false);
    await settleTask(task.id);
    expect(() =>
      getSqlite()
        .prepare(
          `INSERT INTO ledger (id, type, amount, simulated, note, created_at, task_id)
           VALUES ('dup', 'payout', 9, 1, 'dup', 1, ?)`,
        )
        .run(task.id),
    ).toThrow(/UNIQUE/);
  });

  it("should not let refund and settle both commit", async () => {
    const task = await completeVerifiedTask(false);
    await settleTask(task.id);
    expect(() => refundTask(task.id)).toThrow(/already settled|refund refused/);
    expect(getTask(task.id)?.escrowStatus).toBe("released");

    const other = await completeVerifiedTask(false);
    refundTask(other.id);
    await expect(settleTask(other.id)).rejects.toThrow(/refunded/);
    expect(getTask(other.id)?.escrowStatus).toBe("refunded");
    const payouts = getDb()
      .select()
      .from(schema.ledger)
      .all()
      .filter((row) => row.taskId === other.id && row.type === "payout");
    expect(payouts).toHaveLength(0);
  });

  it("should fail closed on live-funded settlement instead of simulating", async () => {
    const task = await completeVerifiedTask(true);
    await expect(settleTask(task.id)).rejects.toThrow(/live settlement failed/);
    expect(getTask(task.id)?.escrowStatus).toBe("locked");
    const rows = getDb()
      .select()
      .from(schema.ledger)
      .all()
      .filter((row) => row.taskId === task.id);
    expect(rows).toHaveLength(0);
  });
});
