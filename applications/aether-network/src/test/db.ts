import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetDbForTests } from "@/lib/db";

export function useTempDb() {
  resetDbForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aether-test-"));
  process.env.AETHER_DB_PATH = path.join(dir, "aether.db");
  resetDbForTests();
  return dir;
}

export function closeTempDb(dir: string) {
  resetDbForTests();
  fs.rmSync(dir, { recursive: true, force: true });
}
