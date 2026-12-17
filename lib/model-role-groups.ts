import type { ModelRoleAssignment } from "./api-types";

// Shared uses describe an existing setting. Only the owning group renders its editor.
export function groupModelRoles(roles: readonly ModelRoleAssignment[], ko: boolean, search: string) {
  const remaining = new Map(roles.filter((role) => !role.hidden).map((role) => [role.role, role]));
  const astra = remaining.get("implAstra");
  const shared = astra?.selector ?? astra?.name;
  const flash = remaining.get("implDeepSeekFlash");
  const query = search.trim().toLowerCase();

  function group(title: string, ids: string[], note?: string, advanced = false) {
    const rows: ModelRoleAssignment[] = [];
    for (const id of ids) {
      const row = remaining.get(id);
      if (!row) continue;
      remaining.delete(id);
      if (!query || [title, row.role, row.name, row.tag, row.selector, row.resolved?.name]
        .some((text) => text?.toLowerCase().includes(query))) rows.push(row);
    }
    return { title, rows, note, advanced };
  }

  return [
    group("Main", ["default"]),
    group("Light", [], flash && (ko
      ? `단순 수정과 문서는 ${flash.role}의 모델을 low로 씁니다.`
      : `Simple edits and documentation use the ${flash.role} model at low effort.`)),
    group("Maker", ["implAstra", "implDeepSeekFlash", "implTerra", "implSonnet", "makerHardUiOpus"]),
    group("Verifier", ["implFable"], shared && (ko
      ? `OpenAI 작업은 implFable로 검증합니다. Anthropic과 DeepSeek 작업은 implAstra 설정을 씁니다. (${shared})`
      : `implFable verifies OpenAI work. Anthropic and DeepSeek work uses implAstra (${shared}).`)),
    group("Reviewer", ["crossReviewOpenAI", "crossReviewAnthropic"]),
    group("Writer", ["draft"]),
    group(ko ? "직접 선택하는 Maker" : "Manual Maker choices", [
      "implSol", "implOpus", "implHaiku", "makerHardCodeOpus", "makerHardCodeSonnet",
    ], undefined, true),
    group(ko ? "비상 대체 모델" : "Emergency fallbacks", [...remaining.keys()].filter((id) => id.endsWith("Fallback")), undefined, true),
    group(ko ? "평가용 검토" : "Evaluation review", ["review"], undefined, true),
    group(ko ? "보조 도구와 기타 역할" : "Helpers and other roles", [...remaining.keys()], undefined, true),
  ].filter(({ title, rows, note }) => rows.length || (note && (!query || title.toLowerCase().includes(query))));
}
