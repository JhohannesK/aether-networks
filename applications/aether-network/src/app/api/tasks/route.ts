import { TASK_TYPES, type TaskType } from "@/lib/agents/registry";
import { createTask, listTasks, publicTask } from "@/lib/market/tasks";
import { isHttpUrl } from "@/lib/utils";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isTaskType(value: string): value is TaskType {
  return (TASK_TYPES as readonly string[]).includes(value);
}

export async function GET() {
  return Response.json({ tasks: listTasks().map(publicTask) });
}

export async function POST(request: Request) {
  const body = (await request.json()) as {
    title?: string;
    url?: string;
    bountyUsdc?: number;
    posterWallet?: string;
    opportunityId?: string;
    taskType?: string;
    inputJson?: unknown;
    outputSchemaJson?: unknown;
    verificationMode?: string;
    isLiveFunded?: boolean;
    parentTaskId?: string;
    rootTaskId?: string;
    delegationDepth?: number;
  };
  if (!body.title) {
    return Response.json({ error: "title required" }, { status: 400 });
  }

  const taskType = body.taskType ?? "web_extraction";
  if (!isTaskType(taskType)) {
    return Response.json({ error: "unsupported taskType" }, { status: 400 });
  }

  if (taskType === "web_extraction") {
    if (!body.url) {
      return Response.json({ error: "title and url required" }, { status: 400 });
    }
    if (!isHttpUrl(body.url)) {
      return Response.json({ error: "url must be http(s)" }, { status: 400 });
    }
  } else if (body.url && !isHttpUrl(body.url)) {
    return Response.json({ error: "url must be http(s)" }, { status: 400 });
  }

  const task = createTask({
    title: body.title,
    url: body.url ?? null,
    bountyUsdc: Number(body.bountyUsdc) > 0 ? Number(body.bountyUsdc) : 10,
    posterWallet: body.posterWallet,
    opportunityId: body.opportunityId,
    taskType,
    inputJson:
      body.inputJson === undefined ? undefined : JSON.stringify(body.inputJson),
    outputSchemaJson:
      body.outputSchemaJson === undefined
        ? undefined
        : JSON.stringify(body.outputSchemaJson),
    verificationMode: body.verificationMode,
    isLiveFunded: Boolean(body.isLiveFunded),
    parentTaskId: body.parentTaskId,
    rootTaskId: body.rootTaskId,
    delegationDepth: body.delegationDepth,
  });
  return Response.json({ task: publicTask(task!) });
}
