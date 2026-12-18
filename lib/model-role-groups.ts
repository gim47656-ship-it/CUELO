import type { ModelRoleAssignment } from "./api-types";

// Shared uses describe an existing setting. Only the owning group renders its editor.
export function groupModelRoles(roles: readonly ModelRoleAssignment[], ko: boolean, search: string) {
  const remaining = new Map(roles.filter((role) => !role.hidden).map((role) => [role.role, role]));
  const astra = remaining.get("implAstra");
  const shared = astra?.selector ?? astra?.name;
  const sonnet = remaining.get("implSonnet");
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
    group("Light", [], sonnet && (ko
      ? `단순 수정, 문서 작성과 읽기 전용 조사에는 ${sonnet.role}을 low 또는 medium으로 씁니다.`
      : `Simple edits, documentation and read-only research use ${sonnet.role} at low or medium effort.`)),
    group("Maker", ["implSonnet", "makerHardCodeOpus", "implAstra", "makerHardUiOpus"]),
    group("Verifier", ["implFable"], shared && (ko
      ? `OpenAI 작업은 implFable로 검증합니다. Anthropic과 DeepSeek 작업은 implAstra 설정을 씁니다. (${shared})`
      : `implFable verifies OpenAI work. implAstra verifies Anthropic and DeepSeek work (${shared}).`)),
    group("Reviewer", ["crossReviewOpenAI", "crossReviewAnthropic"]),
    group("Writer", ["draft"]),
    group(ko ? "직접 선택하는 Maker" : "Manual Maker choices", [
      "implSol", "implOpus", "implHaiku", "implDeepSeekFlash", "implTerra", "makerHardCodeSonnet",
    ], undefined, true),
    group(ko ? "비상 대체 모델" : "Emergency fallbacks", [...remaining.keys()].filter((id) => id.endsWith("Fallback")), undefined, true),
    group(ko ? "평가용 검토" : "Evaluation review", ["review"], undefined, true),
    group(ko ? "보조 도구와 기타 역할" : "Helpers and other roles", [...remaining.keys()], undefined, true),
  ].filter(({ title, rows, note }) => rows.length || (note && (!query || title.toLowerCase().includes(query))));
}
