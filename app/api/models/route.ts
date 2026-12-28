import { cfgEnabledModels } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { stat } from "fs/promises";
import { resolve } from "path";
import { getSupportedEfforts, supportsCodexPersistent } from "@oh-my-pi/pi-catalog/model-thinking";
import { compressedJson } from "@/lib/compressed-json";
import {
  loadModelsWithCache,
  withModelRuntimeError,
  withSafeModelLoadFailure,
  type ModelsData,
} from "@/lib/models-cache";
import { resolveVisibleModels, selectInitialModelScope } from "@/lib/model-scope";
import { listModelRoles, readConfiguredModelRoleRefs, readDefaultModelRole } from "@/lib/model-roles";
import { isRetiredModel } from "@/lib/harness-contracts/retired-providers.mjs";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { getOmpRuntime, getSettingsForCwd, recoverMissingModelRefs } from "@/lib/omp-runtime";

export const dynamic = "force-dynamic";

const modelNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareModelEntries(
  a: { id: string; name: string; provider: string },
  b: { id: string; name: string; provider: string }
): number {
  return modelNameCollator.compare(a.name || a.id, b.name || b.id)
    || modelNameCollator.compare(a.provider, b.provider)
    || modelNameCollator.compare(a.id, b.id);
}

async function loadModels(cwd: string): Promise<ModelsData> {
  const nameMap = new Map<string, string>();
  let defaultModel: { provider: string; modelId: string } | null = null;
  const thinkingLevels: Record<string, string[]> = {};

  const { modelRegistry } = await getOmpRuntime();
  const settings = await getSettingsForCwd(cwd);
  await recoverMissingModelRefs(modelRegistry, readConfiguredModelRoleRefs(settings));
  const modelError = modelRegistry.getError()?.message;
  // `enabledModels` supports globs and fuzzy patterns, so resolve it the same
  // way the CLI does instead of comparing pattern strings literally.
  const scope = await resolveVisibleModels(modelRegistry, cfgEnabledModels.get(settings), settings);
  const { visible, thinkingLevelPins, warnings } = scope;
  // 접은 공급자의 모델과 다른 공급자가 파는 Jev는 고를 수 없다. 이름·추론 단계 표는 지난 세션 표시를 위해 그대로 둔다.
  const selectable = visible.filter((m) => !isRetiredModel(m.provider, m.id));
  const modelList = selectable.map((m) => ({
    id: m.id,
    name: m.name,
    provider: m.provider,
    ...(m.provider === "openai-codex" && m.id === "gpt-6.3-astra" ? { codexPersistent: supportsCodexPersistent(m) } : {}),
  })).sort(compareModelEntries);
  for (const m of visible) {
    const key = `${m.provider}:${m.id}`;
    nameMap.set(key, m.name);
    thinkingLevels[key] = [...getSupportedEfforts(m)];
  }

  const defaultRole = readDefaultModelRole(settings);
  const initial = selectInitialModelScope(scope, {
    ...(defaultRole ? { defaultModel: defaultRole } : {}),
  });
  if (initial.model && !isRetiredModel(initial.model.provider, initial.model.id)) {
    defaultModel = { provider: initial.model.provider, modelId: initial.model.id };
  }

  // omp assigns a model per scope of work; ship the whole role table so the
  // browser's selector can group models the same way `/model` does.
  const roles = listModelRoles(settings, [...selectable], modelRegistry);

  return withModelRuntimeError(
    {
      models: Object.fromEntries(nameMap),
      modelList,
      defaultModel,
      thinkingLevels,
      thinkingLevelMaps: {},
      thinkingLevelPins,
      roles,
      ...(warnings.length > 0 ? { modelScopeWarnings: warnings } : {}),
    },
    modelError,
  );
}

const EMPTY_MODELS: ModelsData = {
  models: {},
  modelList: [],
  defaultModel: null,
  thinkingLevels: {},
  thinkingLevelMaps: {},
  thinkingLevelPins: {},
  roles: [],
};

export async function GET(req: Request) {
  const requestedCwd = new URL(req.url).searchParams.get("cwd") || process.cwd();
  const cwd = resolve(requestedCwd);

  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return Response.json({ error: `Directory does not exist: ${cwd}` }, { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 });
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  try {
    return compressedJson(req, await loadModelsWithCache(cwd, () => loadModels(cwd)));
  } catch {
    return Response.json(withSafeModelLoadFailure(EMPTY_MODELS));
  }
}
