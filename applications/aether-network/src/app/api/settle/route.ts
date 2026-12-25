import { SettlementError, settleTask } from "@/lib/market/settlement";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const body = (await request.json()) as { taskId?: string };
  if (!body.taskId) {
    return Response.json({ error: "taskId required" }, { status: 400 });
  }
  try {
    const result = await settleTask(body.taskId);
    return Response.json({ result });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof SettlementError ? 409 : 500;
    return Response.json({ error: message }, { status });
  }
}
