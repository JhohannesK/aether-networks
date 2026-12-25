import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { emit } from "@/lib/events";
import { nowMs } from "@/lib/utils";
import type { TaskType } from "@/lib/agents/registry";

export type TaskStatus =
  | "open"
  | "claimed"
  | "running"
  | "complete"
  | "failed";

const DISPUTE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function listTasks() {
  return getDb()
    .select()
    .from(schema.tasks)
    .orderBy(desc(schema.tasks.createdAt))
    .all();
}

export function getTask(id: string) {
  return (
    getDb().select().from(schema.tasks).where(eq(schema.tasks.id, id)).get() ??
    null
  );
}

export type TaskRow = NonNullable<ReturnType<typeof getTask>>;

/** HTTP-safe task: omit resultJson so /api/tasks is not an x402 backdoor. */
export function publicTask(task: TaskRow) {
  return { ...task, resultJson: null as string | null };
}

export function createTask(input: {
  title: string;
  url?: string | null;
  bountyUsdc: number;
  posterWallet?: string;
  opportunityId?: string;
  taskType?: TaskType;
  inputJson?: string | null;
  outputSchemaJson?: string | null;
  verificationMode?: string;
  parentTaskId?: string | null;
  rootTaskId?: string | null;
  delegationDepth?: number;
  isLiveFunded?: boolean;
}) {
  const id = crypto.randomUUID();
  const createdAt = nowMs();
  const taskType = input.taskType ?? "web_extraction";
  const bountyUsdc = input.bountyUsdc;
  getDb()
    .insert(schema.tasks)
    .values({
      id,
      title: input.title,
      url: input.url ?? null,
      bountyUsdc,
      status: "open",
      posterWallet: input.posterWallet ?? null,
      opportunityId: input.opportunityId ?? null,
      taskType,
      inputJson:
        input.inputJson ??
        (input.url ? JSON.stringify({ url: input.url }) : null),
      outputSchemaJson: input.outputSchemaJson ?? null,
      verificationMode: input.verificationMode ?? "replay",
      escrowStatus: bountyUsdc > 0 ? "locked" : "pending",
      disputeDeadlineAt: createdAt + DISPUTE_WINDOW_MS,
      parentTaskId: input.parentTaskId ?? null,
      rootTaskId: input.rootTaskId ?? id,
      delegationDepth: input.delegationDepth ?? 0,
      isLiveFunded: input.isLiveFunded ? 1 : 0,
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  getDb()
    .insert(schema.jobs)
    .values({
      id: crypto.randomUUID(),
      kind: "run-task",
      payloadJson: JSON.stringify({ taskId: id }),
      status: "queued",
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  emit("info", `Task posted: ${input.title} · ${input.bountyUsdc} USDC`);
  return getTask(id);
}

export function setTaskStatus(
  id: string,
  status: TaskStatus,
  patch: Partial<{
    hunterId: string | null;
    resultJson: string | null;
    sessionId: string | null;
  }> = {},
) {
  getDb()
    .update(schema.tasks)
    .set({
      status,
      updatedAt: nowMs(),
      ...patch,
    })
    .where(eq(schema.tasks.id, id))
    .run();
}
