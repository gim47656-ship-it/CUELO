import { cfgEnabledModels } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { NextResponse } from "next/server";
import { resolve } from "path";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { getOmpRuntime, getSettingsForCwd, recoverMissingModelRefs } from "@/lib/omp-runtime";
import { listModelRoles, readConfiguredModelRoleRefs, writeModelRole, type ModelRoleScope } from "@/lib/model-roles";
import { isRetiredModelSelector } from "@/lib/harness-contracts/retired-providers.mjs";
import { resolveVisibleModels } from "@/lib/model-scope";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

async function requireAllowedCwd(rawCwd: string | null): Promise<{ cwd: string } | { error: NextResponse }> {
  if (!rawCwd) return { error: NextResponse.json({ error: "cwd required" }, { status: 400 }) };
  const cwd = resolve(rawCwd);
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { error: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }
  return { cwd };
}

// GET /api/model-roles?cwd=<path> — every role omp knows, with its assignment.
export async function GET(req: Request) {
  const result = await requireAllowedCwd(new URL(req.url).searchParams.get("cwd"));
  if ("error" in result) return result.error;

  try {
    const { modelRegistry } = await getOmpRuntime();
    const settings = await getSettingsForCwd(result.cwd);
    await recoverMissingModelRefs(modelRegistry, readConfiguredModelRoleRefs(settings));
    const { visible } = await resolveVisibleModels(modelRegistry, cfgEnabledModels.get(settings), settings);
    return NextResponse.json({ roles: listModelRoles(settings, [...visible], modelRegistry) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

/**
 * PUT /api/model-roles  body: { cwd, role, selector, scope }
 *
 * `selector` is omp's own model-role syntax — `provider/modelId` with an
 * optional `:thinkingLevel` suffix — so a value written here reads back
 * identically in `omp`'s `/model` selector. `selector: null` clears the role at
 * that layer and lets the next layer down take over.
 */
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as {
      cwd?: string;
      role?: string;
      selector?: string | null;
      scope?: ModelRoleScope;
    };
    const result = await requireAllowedCwd(body.cwd ?? null);
    if ("error" in result) return result.error;

    const role = body.role?.trim();
    if (!role) return NextResponse.json({ error: "role required" }, { status: 400 });
    const scope: ModelRoleScope = body.scope === "project" ? "project" : "global";
    const selector = typeof body.selector === "string" ? body.selector.trim() : undefined;
    // 접은 공급자(B.AI, TypeSafe) 모델과 다른 공급자가 파는 Jev를 역할에 새로 지정하지 못하게 한다. 비우기(selector 없음)와 기존 지정은 그대로다.
    if (selector && isRetiredModelSelector(selector)) {
      return NextResponse.json({ error: "That model is no longer offered" }, { status: 400 });
    }

    const runtime = await getOmpRuntime();
    const settingsToWrite = scope === "global"
      ? runtime.settings
      : await getSettingsForCwd(result.cwd);
    writeModelRole(settingsToWrite, role, selector || undefined, scope);
    await settingsToWrite.flush();
    invalidateModelsCache();

    // Global roles are written through the canonical process-wide Settings
    // instance; re-scope after the flush so project overrides are reflected in
    // the response and in the next modal load.
    const settings = await getSettingsForCwd(result.cwd);
    const { modelRegistry } = runtime;
    await recoverMissingModelRefs(modelRegistry, readConfiguredModelRoleRefs(settings));
    const { visible } = await resolveVisibleModels(modelRegistry, cfgEnabledModels.get(settings), settings);
    return NextResponse.json({ roles: listModelRoles(settings, [...visible], modelRegistry) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
