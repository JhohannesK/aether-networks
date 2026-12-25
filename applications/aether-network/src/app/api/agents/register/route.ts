import { registerAgent, RegistryError } from "@/lib/agents/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }

  try {
    const result = await registerAgent(
      (body ?? {}) as Parameters<typeof registerAgent>[0],
    );
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof RegistryError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
