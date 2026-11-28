/* Exposes the running server's build id so a long-lived tab can tell it has
   fallen behind a new deploy — see components/version-watcher.tsx. Read once
   and cached in memory: this file never changes for the lifetime of a given
   server process, and it would otherwise be a disk read on every poll from
   every open tab. */
import { readFileSync } from "node:fs";
import path from "node:path";

let cached: string | null = null;
function buildId() {
  if (cached) return cached;
  try {
    cached = readFileSync(path.join(process.cwd(), ".next", "BUILD_ID"), "utf8").trim();
  } catch {
    // Dev server has no BUILD_ID file — never a "new version" to report.
    cached = "dev";
  }
  return cached;
}

export async function GET() {
  return Response.json({ id: buildId() }, { headers: { "Cache-Control": "no-store" } });
}
