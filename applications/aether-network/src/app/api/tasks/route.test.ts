import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET, POST } from "@/app/api/tasks/route";
import { ensureHunters } from "@/lib/agents/hunters";
import { closeTempDb, useTempDb } from "@/test/db";

describe("GET /api/tasks redaction", () => {
  let dir = "";

  beforeEach(() => {
    dir = useTempDb();
    ensureHunters();
  });

  afterEach(() => {
    closeTempDb(dir);
  });

  it("should omit resultJson from listed tasks", async () => {
    const created = await POST(
      new Request("http://127.0.0.1/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Public bounty",
          url: "https://example.com",
          bountyUsdc: 10,
        }),
      }),
    );
    const createdBody = (await created.json()) as {
      task: { resultJson: string | null; escrowStatus: string; isLiveFunded: number };
    };
    expect(createdBody.task.resultJson).toBeNull();
    expect(createdBody.task.escrowStatus).toBe("locked");
    expect(createdBody.task.isLiveFunded).toBe(0);

    const listed = await GET();
    const payload = (await listed.json()) as {
      tasks: Array<{ resultJson: string | null }>;
    };
    expect(payload.tasks[0]?.resultJson).toBeNull();
  });
});
