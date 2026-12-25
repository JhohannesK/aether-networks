import { eq } from "drizzle-orm";
import { getDb, schema, withTransaction } from "@/lib/db";
import { nowMs } from "@/lib/utils";

export const ESCROW_STATUSES = [
  "pending",
  "locked",
  "released",
  "refunded",
] as const;
export type EscrowStatus = (typeof ESCROW_STATUSES)[number];

export class EscrowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EscrowError";
  }
}

export function isEscrowStatus(value: string): value is EscrowStatus {
  return (ESCROW_STATUSES as readonly string[]).includes(value);
}

export function lockEscrow(taskId: string) {
  return withTransaction(() => {
    const db = getDb();
    const task = db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .get();
    if (!task) throw new EscrowError(`task ${taskId} missing`);
    if (task.escrowStatus === "locked") return task;
    if (task.escrowStatus !== "pending") {
      throw new EscrowError(
        `task ${taskId} escrow is ${task.escrowStatus}, cannot lock`,
      );
    }
    db.update(schema.tasks)
      .set({ escrowStatus: "locked", updatedAt: nowMs() })
      .where(eq(schema.tasks.id, taskId))
      .run();
    return db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .get()!;
  });
}

export function transitionEscrow(
  taskId: string,
  from: EscrowStatus,
  to: Extract<EscrowStatus, "released" | "refunded">,
) {
  const db = getDb();
  const task = db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .get();
  if (!task) throw new EscrowError(`task ${taskId} missing`);
  if (task.escrowStatus === to) return task;
  if (task.escrowStatus !== from) {
    throw new EscrowError(
      `task ${taskId} escrow is ${task.escrowStatus}, expected ${from}`,
    );
  }
  db.update(schema.tasks)
    .set({ escrowStatus: to, updatedAt: nowMs() })
    .where(eq(schema.tasks.id, taskId))
    .run();
  return db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .get()!;
}
