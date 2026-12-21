import { compressedJson } from "@/lib/compressed-json";
import { getRpcSessionInfos } from "@/lib/rpc-manager";
import { readArchivedIds } from "@/lib/session-archive";
import { listAllSessions, mergeSessionLists } from "@/lib/session-reader";

// Cleanup needs fresh membership and timestamps, not titles, paths or worktree metadata.
export async function GET(req: Request) {
  const persisted = await listAllSessions({ force: false });
  const archived = readArchivedIds();
  const sessions = mergeSessionLists(persisted, getRpcSessionInfos())
    .filter(({ id }) => !archived.has(id))
    .map(({ id, modified }) => ({ id, modified }));
  return compressedJson(req, { sessions, complete: true }, { headers: { "Cache-Control": "no-store" } });
}
