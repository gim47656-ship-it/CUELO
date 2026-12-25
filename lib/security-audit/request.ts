import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "../file-access";
import { AuditBusyError } from "./runner";
import { ScopeError } from "./scope";
import { ScopeConflictError } from "./store";

/** `code` is stable for clients; `error` is the sentence to show. */
export const fail = (error: string, status: number, code: string) => Response.json({ error, code }, { status });

/** Run `work` on a project folder CUELO may open, turning the audit's own errors into answers. */
export async function withProject(requested: unknown, work: (cwd: string) => Promise<Response>): Promise<Response> {
  if (typeof requested !== "string" || !requested.trim()) return fail("cwd required", 400, "invalid_request");
  try {
    const cwd = resolve(requested);
    const allowed = await getAllowedFileRoots();
    if (!isFilePathAllowed(cwd, allowed)) return fail("Access denied", 403, "access_denied");
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) return fail("프로젝트 폴더가 없습니다.", 404, "project_not_found");
    if (!isExistingFilePathAllowed(cwd, allowed)) return fail("Access denied", 403, "access_denied");
    return await work(await realpath(cwd));
  } catch (error) {
    if (error instanceof ScopeError) return fail(error.message, 400, "invalid_scope");
    if (error instanceof ScopeConflictError) return fail(error.message, 409, "scope_conflict");
    if (error instanceof AuditBusyError) return fail(error.message, 409, "audit_busy");
    return fail(error instanceof Error ? error.message : String(error), 500, "internal");
  }
}
