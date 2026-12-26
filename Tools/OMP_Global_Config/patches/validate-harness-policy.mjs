#!/usr/bin/env node

// 정본 하네스 정책의 구조 검사기.
//
// 이 검사기는 정책이 "무엇을 말하는지"를 다시 적지 않는다. 예전에는 harness-policy.json 의
// 객체 전체와 config.yml 의 모델·effort 값, 그리고 AGENTS.md·SOP·notices 의 문장을
// 정규식으로 다시 박아 두었다. 그 결과 정책 문구 한 줄을 고칠 때마다 같은 뜻을 이 파일과
// 생성물에 다시 써야 했고, 검사기는 드리프트가 아니라 표현 변경을 잡아 재작업을 키웠다.
//
// 여기서 지키는 것은 표현이 아니라 계약의 구조다.
//   - 정책 JSON 의 구조적 유효성(키 집합, 타입, 필수 라우팅 모드)
//   - 참조 해석 가능성(*ConfigPath -> config.yml, 역할 이름 -> agent/sop + agent/agents)
//   - 금지된 권한(정책 선언과 생성물 도구 목록 불일치, 역할에 승인되지 않은 도구)
//   - 승인 경계와 high-risk 검수 의무(Main 소유)
// 모델·effort 정본은 config.yml 이고 생성물과의 일치는 `node patches/build-agents.mjs --check`
// 가 바이트로 증명한다. 현재 Main·Maker 기준선도 아래 계약과 대조한다.
//
//   node patches/validate-harness-policy.mjs [--json] [--root <경로>]

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cliArguments = process.argv.slice(2);
let root = defaultRoot;
let requestedJson = false;
const unknownArguments = [];
for (let index = 0; index < cliArguments.length; index += 1) {
  const argument = cliArguments[index];
  if (argument === "--json") {
    requestedJson = true;
    continue;
  }
  if (
    argument === "--root" &&
    index + 1 < cliArguments.length &&
    !cliArguments[index + 1].startsWith("--")
  ) {
    root = resolve(cliArguments[index + 1]);
    index += 1;
    continue;
  }
  unknownArguments.push(argument);
}

const policyPath = "agent/rules/harness-policy.json";
const configPath = "agent/config.yml";
const taskGuardSourcePath = "agent/extensions/command-guard/task-guard.ts";
const taskGuardRulePath = "agent/rules/task-guard.md";
// 발주 지침이 사는 자리들. guard template(정본)과 그것을 실제 발주에 쓰는 두 안내가 갈라지면
// producer는 필수 규칙을 따랐는데 카드 제목이 비는 모순이 다시 생긴다.
const dispatchGuidePaths = ["agent/AGENTS.md", "agent/rules/subagent.md"];
const expectedConcurrencyPath = "task.maxConcurrency";
const errors = [];
let checkCount = 0;

// 최상위 키 집합은 구조다. 값이 아니라 절(節)이 사라지거나 오타로 늘어나는 것을 막는다.
const expectedTopLevelKeys = [
  "approvalBoundaries",
  "implementationOwnership",
  "industrialHighRisk",
  "mainLane",
  "harnessModelRoles",
  "maxConcurrencyConfigPath",
  "projectValidation",
  "requiredBriefContext",
  "roles",
  "routing",
  "schemaVersion",
];

const requiredRoutingModes = [
  "reviewPacket",
  "actualSurfaceValidation",
  "routine",
  "large",
  "high-risk",
];

// 정식 역할은 Main·maker 둘이다. phone-operator는 폰 프로필에만 있는 제한된 child 예외이며
// 정식 역할이나 이 미러의 생성 정의로 추가하지 않는다.
const canonicalRoles = ["main", "maker"];
const retiredRoles = ["planner", "scout", "designer", "interaction-tester", "validator", "maker-deep", "checker-deep", "sonic", "checker"];

// 정책이 선언한 도구 목록 <-> 생성물 머리말. 두 곳이 갈라지면 권한 경계가 문서에만 남는다.
const policyToolContracts = [
  ["maker", "routing.actualSurfaceValidation.tools"],
];

// 안전·승인·검수 의미가 걸린 machine ID. 목록을 늘리는 것은 자유이고, 여기 적힌 항목이 빠지면
// 승인 경계나 검수 대상이 조용히 사라진다. 산문 문구가 아니라 식별자만 본다.
const requiredPolicyMembers = [
  ["approvalBoundaries", ["secret-or-personal-data-exposure", "cost-incurrence", "irreversible-bulk-deletion-of-user-data", "restart-that-cuts-running-sessions"]],
  ["industrialHighRisk", [
    "direct-equipment-operation-or-output",
    "irreversible-measurement-data-loss",
    "physical-safety-interlocks-or-outputs",
  ]],
  ["projectValidation.forbidden", ["other-owners-files", "install", "deploy", "commit", "verdict"]],
  ["routing.actualSurfaceValidation.actionsRequiringExplicitBriefAndApplicableUserApproval", [
    "spend-money",
    "send-secrets-or-personal-data-outside",
    "irreversible-bulk-deletion-of-user-data",
    "restart-that-cuts-running-sessions",
  ]],
  ["routing.large.reviewRouting.integrationRisk.triggers", [
    "public-or-shared-interface",
    "cross-module-contract",
    "shared-state",
    "data-flow",
    "complex-state-transition",
    "multiple-maker-changes-converging-on-one-execution-path",
    "meaningful-existing-caller-regression-risk",
    "auth-authz-or-secret-review",
    "main-cannot-close-with-provided-evidence",
  ]],
  ["routing.high-risk.triggers", [
    "repository-material-risk",
    "industrial-material-risk",
  ]],
  // 실행 환경이 아니라 고치는 코드의 성질로 high-risk를 판정하는 자리. Main 지침과 하위 역할
  // 지침이 같은 정본을 읽어야 기준이 갈라지지 않는다. 항목은 도메인 중립 분류이며, 프로젝트별
  // 구체 목록은 프로젝트 저장소의 AGENTS.md가 이 분류에 사상한다(여기에 복사하지 않는다).
  ["routing.high-risk.materialRiskDefinition.codeNatureTriggers", [
    "physical-equipment-or-safety",
    "irreversible-data-loss",
    "external-payment-or-transmission",
    "authentication-or-secret-boundary",
  ]],
  ["requiredBriefContext", [
    "repository-scope",
    "user-intent-and-acceptance",
    "preserved-behavior",
    "interfaces-and-ownership",
    "risk-and-approval",
    "validation",
    "language",
    "applicable-upstream-decisions-and-evidence",
  ]],
  ["routing.actualSurfaceValidation.briefRequired", [
    "actual-surface",
    "allowed-actions",
    "expected-observations",
    "artifact-destination",
    "approval-state",
  ]],
  ["projectValidation.evidence", [
    "slice-id",
    "covered-revision-and-inputs",
    "exact-command",
    "cwd",
    "exit-status",
    "duration",
    "concise-observation",
    "raw-artifact-locator",
    "reused-evidence-and-basis",
    "unverified-conditions",
  ]],
  // 확인된 delta를 owner가 Main에게 넘기는 한 통의 내용물. 이 항목이 줄면 중간 검수가 볼 좌표
  // (어느 revision의 어느 경로를, 어떤 미완 검사와 함께)가 조용히 빠져 Main이 다시 캐묻는다.
  ["mainLane.workerReview.deliveryGuarantee.payload", [
    "revision-id",
    "changed-paths",
    "validation-state-with-each-pending-check-owner",
    "evidence-locators",
  ]],
  // 같은 채널을 단계 진행 보고로 늘리는 것을 막는 항목. 빠지면 저장할 때마다의 알림이나 diff
  // 본문이 허용된 전달로 읽혀, 한 revision 한 통이라는 계약이 무의미해진다.
  ["mainLane.workerReview.deliveryGuarantee.prohibited", [
    "per-file-save-notice",
    "per-step-progress-chatter",
    "inline-diff-or-raw-output-body",
    "second-dm-for-an-unchanged-revision",
  ]],
  ["roles.retired", retiredRoles],
];

// 이름이 바뀌면 권한·검수 주체가 달라지는 자리. 설치된 역할 해석만으로는 구현자가 자기 검수자가
// 되는 배치도 통과하므로 여기서 역할 identity를 고정한다.
const criticalRoleIdentities = [
  ["projectValidation.executionOwner", "maker"],
  ["projectValidation.decisionOwner", "main"],
  ["routing.actualSurfaceValidation.executionOwner", "maker"],
  ["routing.actualSurfaceValidation.decisionOwner", "main"],
  ["routing.actualSurfaceValidation.codeAndPolicyReviewOwner", "main"],
  ["routing.large.implementation", "maker"],
  ["routing.large.reviewRouting.integrationRisk.reviewer", "main"],
  ["routing.large.finalDecisionOwner", "main"],
  ["routing.high-risk.implementation", "maker"],
  ["routing.high-risk.reviewer", "main"],
  ["routing.high-risk.finalDecisionOwner", "main"],
  ["routing.routine.finalDecisionOwner", "main"],
  ["routing.routine.implementation", "maker"],
  ["implementationOwnership.ordinaryOwner", "main"],
  ["implementationOwnership.reviewOwner", "main"],
  ["implementationOwnership.integrationOwner.role", "maker"],
];

// 권한·승인·검수·증거 계약이 실제로 사는 중첩 자리. 문장 내용이 아니라 존재와 타입만 본다.
// 산문 계약의 정본은 규칙 문서다. 여기에 문장을 다시 적지 않는다.
const requiredPolicyShapes = [
  ["projectValidation.sourceAccess", "string"],
  ["routing.reviewPacket.evidence", "string"],
  ["routing.routine.childDispatch", "string"],
  ["routing.high-risk.unresolvedSafetyRisk", "string"],
  ["routing.high-risk.materialRiskDefinition.ordinaryWork", "string"],
  ["routing.high-risk.materialRiskDefinition.legacyEncodingProtection", "string"],
  ["routing.high-risk.materialRiskDefinition.projectOverlay", "string"],
  ["routing.high-risk.materialRiskDefinition.axesAreIndependent", "string"],
  ["mainLane.workerReview.triggers", "list"],
  ["mainLane.workerReview.boundaries", "list"],
  ["mainLane.workerReview.deliveryGuarantee.owner", "string"],
  ["mainLane.workerReview.deliveryGuarantee.when", "string"],
  ["mainLane.workerReview.deliveryGuarantee.channel", "string"],
  ["mainLane.workerReview.deliveryGuarantee.terminalDelta", "string"],
  ["roles.coreBuiltinAgents.suppression", "string"],
];

// 확인된 delta 전달 계약의 자식 키 집합. 이 자리는 누가·언제·어떤 채널로 무엇을 보내고 무엇을
// 보내지 않는가를 담으므로, 키가 빠지면 그 조항 하나가 조용히 사라지고 낯선 키는 다른 계약을
// 몰래 들여온다. 그래서 다른 자리와 달리 키 집합을 정확히 대조한다.
const deliveryGuaranteeKeys = ["owner", "when", "channel", "payload", "prohibited", "terminalDelta"];

// 누적 child budget의 기계 판독 계약. 새 범용 숫자 설정 엔진을 만들지 않고 이 네 자리만 runtime과
// 운영 규칙에 맞춘다. 키가 늘면 역할별 예외 budget 같은 두 번째 계약이 조용히 생긴 것이므로 거부한다.
const taskBudgetKeys = [
  "runtimeLimits",
  "cancelRefundLimit",
  "redirectPreservesUsage",
  "concurrencyIsSeparate",
];
const taskBudgetRuntimeLimitKeys = ["primaryMaker", "reworkMaker", "total"];

// 역할이 실제로 가질 수 있는 도구. 금지 목록만 두면 새 도구(git_finalize 등)가 조용히 통과한다.
const roleToolAllowlists = {
  maker: ["read", "bash", "edit", "write", "grep", "glob", "skim", "draft", "lsp", "eval", "generate_image", "ast_grep", "ast_edit", "debug", "todo", "web_search", "windows_build", "windows_control", "vm_exec", "vm_serve", "ego_browser", "checkpoint", "cross_review", "slop_check"],
};

const modelOrProviderIdPattern = /(?:\b(?:anthropic|openai(?:-codex)?|opencode(?:-[a-z]+)?|cursor)\/|\b(?:gpt|claude|gemini|grok|deepseek|qwen|kimi|glm|llama|mistral)-[a-z0-9._-]+)/i;
const allowedNumericPolicyPaths = new Set([
  "$.schemaVersion",
  "$.routing.taskBudget.runtimeLimits.primaryMaker",
  "$.routing.taskBudget.runtimeLimits.reworkMaker",
  "$.routing.taskBudget.runtimeLimits.total",
  "$.routing.taskBudget.cancelRefundLimit",
]);

function check(condition, message) {
  checkCount += 1;
  if (!condition) errors.push(message);
}

function readText(relativePath) {
  try {
    return readFileSync(join(root, relativePath), "utf8")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n/g, "\n");
  } catch (error) {
    errors.push(`${relativePath}: ${error instanceof Error ? error.message : String(error)}`);
    return "";
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isStringList(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(isNonEmptyString) &&
    new Set(value).size === value.length
  );
}


function valueAt(source, dottedPath) {
  let current = source;
  for (const key of dottedPath.split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

function stripYamlComment(value) {
  let singleQuoted = false;
  let doubleQuoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === "'" && !doubleQuoted) singleQuoted = !singleQuoted;
    if (character === '"' && !singleQuoted && value[index - 1] !== "\\") {
      doubleQuoted = !doubleQuoted;
    }
    if (
      character === "#" &&
      !singleQuoted &&
      !doubleQuoted &&
      (index === 0 || /\s/.test(value[index - 1]))
    ) {
      return value.slice(0, index).trim();
    }
  }
  return value.trim();
}

function parseYamlScalar(value) {
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function readYamlScalarAtPath(text, dottedPath) {
  const wanted = dottedPath.split(".");
  const stack = [];
  const lines = text.split("\n");

  for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
    const line = lines[lineNumber];
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (/^\t/.test(line)) {
      throw new Error(`${lineNumber + 1}행이 탭 들여쓰기를 사용한다.`);
    }

    const match = /^( *)([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;

    const indent = match[1].length;
    const key = match[2];
    const rawValue = stripYamlComment(match[3]);
    while (stack.length > 0 && stack.at(-1).indent >= indent) stack.pop();

    const currentPath = [...stack.map((entry) => entry.key), key];
    if (currentPath.length === wanted.length && currentPath.every((part, index) => part === wanted[index])) {
      if (rawValue === "") {
        throw new Error(`${dottedPath}가 스칼라가 아니라 매핑이다.`);
      }
      return parseYamlScalar(rawValue);
    }

    if (rawValue === "") stack.push({ indent, key });
  }

  throw new Error(`${dottedPath}를 찾지 못했다.`);
}

// 정책 안에는 모델·공급자 id와 임의의 숫자가 없어야 한다. 모델 정본은 config.yml뿐이고,
// 숫자 한도는 runtime과 exact 일치를 검사하는 routing.taskBudget의 네 필드만 추가로 허용한다.
function scanPolicyData(value, dataPath = "$") {
  if (typeof value === "number") {
    check(
      allowedNumericPolicyPaths.has(dataPath),
      `${dataPath}에 허용되지 않은 숫자가 있다. 정책 숫자는 schemaVersion과 routing.taskBudget의 검증된 한도만 허용한다.`,
    );
    return;
  }

  if (typeof value === "string") {
    check(!modelOrProviderIdPattern.test(value), `${dataPath}에 모델 또는 공급자 id가 있다.`);
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((entry, index) => scanPolicyData(entry, `${dataPath}[${index}]`));
    return;
  }

  if (!isPlainObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    scanPolicyData(entry, `${dataPath}.${key}`);
  }
}

/** `*ConfigPath` 로 끝나는 모든 키의 값을 모은다. 이 값은 config.yml 에서 해석돼야 한다. */
function collectConfigReferences(value, dataPath = "$", found = []) {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectConfigReferences(entry, `${dataPath}[${index}]`, found));
    return found;
  }
  if (!isPlainObject(value)) return found;
  for (const [key, entry] of Object.entries(value)) {
    if (key.endsWith("ConfigPath")) {
      // 값이 문자열이 아니어도 건너뛰지 않는다. 건너뛰면 `modelConfigPath: []` 같은 값이
      // "참조가 없음"으로 취급돼 해석 실패가 사라진다.
      found.push([`${dataPath}.${key}`, entry]);
      continue;
    }
    collectConfigReferences(entry, `${dataPath}.${key}`, found);
  }
  return found;
}

/** 생성물 머리말의 `tools: [...]` 목록. 없으면 null. */
function readAgentTools(role) {
  const text = readText(`agent/agents/${role}.md`);
  const match = /^tools:\s*\[([^\]]*)\]\s*$/m.exec(text);
  if (match === null) return null;
  return match[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}


/** 생성물 머리말의 `thinking-level:` 값. 없으면 null. */
function readAgentThinkingLevel(role) {
  const match = /^thinking-level:\s*(\S+)\s*$/m.exec(readText(`agent/agents/${role}.md`));
  return match === null ? null : match[1];
}


if (unknownArguments.length > 0) {
  errors.push(`알 수 없는 인자: ${unknownArguments.join(", ")}`);
}

const rawPolicy = readText(policyPath);
let policy = null;
if (rawPolicy !== "") {
  try {
    policy = JSON.parse(rawPolicy);
    if (!isPlainObject(policy)) {
      errors.push(`${policyPath}: 최상위 값은 객체여야 한다.`);
      policy = null;
    }
  } catch (error) {
    errors.push(`${policyPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
} else {
  errors.push(`${policyPath}: 파일이 비어 있다.`);
}

// runtime 상수와 사람이 읽는 운영 규칙을 좁은 정규식으로 읽는다. 이 값들은 policy의
// routing.taskBudget과 exact 일치해야 하며, 다른 정책 숫자를 읽는 범용 파서는 의도적으로 두지 않는다.
const rawTaskGuardSource = readText(taskGuardSourcePath);
const runtimeBudgetMatch =
  /export const TASK_BUDGET_LIMITS = Object\.freeze\(\{\s*primaryMaker:\s*(\d+),\s*reworkMaker:\s*(\d+),\s*total:\s*(\d+),\s*\}\);/m.exec(
    rawTaskGuardSource,
  );
const runtimeRefundMatch =
  /export const CANCEL_REFUND_LIMIT = (\d+);/.exec(rawTaskGuardSource);
const runtimeTaskBudget =
  runtimeBudgetMatch && runtimeRefundMatch
    ? {
        primaryMaker: Number(runtimeBudgetMatch[1]),
        reworkMaker: Number(runtimeBudgetMatch[2]),
        total: Number(runtimeBudgetMatch[3]),
        cancelRefundLimit: Number(runtimeRefundMatch[1]),
      }
    : null;
if (rawTaskGuardSource !== "" && runtimeBudgetMatch === null) {
  errors.push(`${taskGuardSourcePath}: TASK_BUDGET_LIMITS 정적 객체를 읽지 못했다.`);
}
if (rawTaskGuardSource !== "" && runtimeRefundMatch === null) {
  errors.push(`${taskGuardSourcePath}: CANCEL_REFUND_LIMIT 정적 상수를 읽지 못했다.`);
}

const rawTaskGuardRule = readText(taskGuardRulePath);
const ruleBudgetMatch =
  /runtime hard budget은 사용자 입력당 `primary Maker (\d+)`, `rework Maker (\d+)`, `총 child (\d+)`/.exec(
    rawTaskGuardRule,
  );
const ruleRefundMatch = /요청당 `(\d+)` 슬롯까지만 환불해/.exec(rawTaskGuardRule);
const ruleTaskBudget =
  ruleBudgetMatch && ruleRefundMatch
    ? {
        primaryMaker: Number(ruleBudgetMatch[1]),
        reworkMaker: Number(ruleBudgetMatch[2]),
        total: Number(ruleBudgetMatch[3]),
        cancelRefundLimit: Number(ruleRefundMatch[1]),
      }
    : null;
if (rawTaskGuardRule !== "" && ruleBudgetMatch === null) {
  errors.push(`${taskGuardRulePath}: runtime hard budget 문구에서 누적 한도를 읽지 못했다.`);
}
if (rawTaskGuardRule !== "" && ruleRefundMatch === null) {
  errors.push(`${taskGuardRulePath}: 취소 환불 상한 문구를 읽지 못했다.`);
}

// 발주 template과 그것을 실제 발주에 쓰는 안내가 같은 소비 계약을 봐야 한다. subagent 카드 제목은
// `TASK_GUARD` 밖의 공유 메타 `TASK_TITLE`에서 오고, 그 줄이 template에서 guard 필드 안쪽이나 앞으로
// 들어가면 소비자는 제목을 읽지 못하거나 뒤 guard 필드가 블록에서 잘린다. 소비자 파서를 여기서
// 다시 구현하지 않고, guard 필드 여섯 이름과의 순서만 본다.
const taskGuardFence = /```text\r?\n([\s\S]*?)```/.exec(rawTaskGuardRule);
const taskGuardTemplateLines = taskGuardFence
  ? taskGuardFence[1]
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
  : [];
const guardMarkerIndex = taskGuardTemplateLines.findIndex((line) => line === "TASK_GUARD:");
check(
  guardMarkerIndex >= 0,
  `${taskGuardRulePath}: 발주 template에서 TASK_GUARD 블록을 읽지 못했다(정본 template이 사라지면 producer가 필드 없이 발주한다).`,
);
const guardFieldNames = [
  "WORK_CLASS",
  "PURPOSE",
  "BLOCKS_PRIMARY",
  "PRIMARY_DELIVERABLE",
  "OWNED_PATHS",
  "FINDING_ID",
];
let guardFieldEnd = guardMarkerIndex;
while (
  guardFieldEnd + 1 < taskGuardTemplateLines.length &&
  guardFieldNames.some((name) => taskGuardTemplateLines[guardFieldEnd + 1].startsWith(`${name}:`))
) {
  guardFieldEnd += 1;
}
for (const name of ["TASK_TITLE", "TODO_TASKS"]) {
  const index = taskGuardTemplateLines.findIndex((line) => line.startsWith(`${name}:`));
  check(
    index > guardFieldEnd,
    `${taskGuardRulePath}: 발주 template의 ${name}이 마지막 guard 필드 뒤에 있지 않다(guard 필드로 만들거나 앞에 두면 카드 제목이 비거나 뒤 guard 필드가 블록에서 잘린다).`,
  );
}
// 정본 template을 가리키지 않는 안내는 producer가 필수 규칙을 지키고도 제목을 빠뜨리게 만든다.
for (const path of dispatchGuidePaths) {
  const guide = readText(path);
  check(
    guide.includes("rule://task-guard") && guide.includes("TASK_TITLE"),
    `${path}: 발주 지침이 rule://task-guard의 공유 메타(TASK_TITLE)를 가리키지 않는다(정본 template과 실제 발주 안내가 갈라진다).`,
  );
}

// 설치된 역할 정본. 조각과 생성물이 모두 있어야 정책이 그 이름을 라우팅에 쓸 수 있다.
const knownRoles = new Set();
const sopDirectory = join(root, "agent", "sop");
const agentsDirectory = join(root, "agent", "agents");
if (existsSync(sopDirectory) && existsSync(agentsDirectory)) {
  const fragments = new Set(
    readdirSync(sopDirectory)
      .filter((name) => name.endsWith(".md") && !name.startsWith("_"))
      .map((name) => name.slice(0, -3)),
  );
  for (const name of readdirSync(agentsDirectory).filter((name) => name.endsWith(".md"))) {
    const role = name.slice(0, -3);
    if (fragments.has(role)) knownRoles.add(role);
  }
} else {
  errors.push("agent/sop 또는 agent/agents 디렉터리가 없다.");
}

if (policy !== null) {
  const actualTopLevelKeys = Object.keys(policy).sort();
  check(
    actualTopLevelKeys.join("\u0000") === [...expectedTopLevelKeys].sort().join("\u0000"),
    `정책 최상위 키 집합이 다르다: ${actualTopLevelKeys.join(", ")}`,
  );
  check(policy.schemaVersion === 5, "schemaVersion은 5여야 한다.");
  check(isStringList(policy.approvalBoundaries), "approvalBoundaries는 비지 않은 고유 문자열 목록이어야 한다.");
  check(isStringList(policy.industrialHighRisk), "industrialHighRisk는 비지 않은 고유 문자열 목록이어야 한다.");
  check(isStringList(policy.requiredBriefContext), "requiredBriefContext는 비지 않은 고유 문자열 목록이어야 한다.");
  // install.mjs `--role` and the app's Model roles panel read this one list. agyAccount is an account key, not a role.
  check(
    isStringList(policy.harnessModelRoles) && !policy.harnessModelRoles.includes("agyAccount"),
    "harnessModelRoles는 비지 않은 고유 문자열 목록이어야 하고 agyAccount를 담지 않는다.",
  );
  check(
    policy.maxConcurrencyConfigPath === expectedConcurrencyPath,
    `maxConcurrencyConfigPath는 "${expectedConcurrencyPath}"여야 한다.`,
  );
  for (const key of ["mainLane", "projectValidation", "implementationOwnership", "routing", "roles"]) {
    check(isPlainObject(policy[key]), `${key}는 객체여야 한다.`);
  }

  // 역할 종류는 정확히 Main·maker 둘이다. 늘어나면 2역할 계약이 조용히 깨진다.
  const declaredRoles = Array.isArray(policy.roles?.set) ? policy.roles.set : [];
  check(
    declaredRoles.length === canonicalRoles.length &&
      canonicalRoles.every((role, index) => declaredRoles[index] === role),
    `roles.set은 ${canonicalRoles.join(", ")} 순서 그대로여야 한다: ${declaredRoles.join(", ")}`,
  );
  const childExceptions = policy.roles?.childExceptions;
  check(
    isPlainObject(childExceptions) &&
      Object.keys(childExceptions).join(",") === "phone-operator",
    "roles.childExceptions는 phone-operator 예외 하나만 선언해야 한다.",
  );
  const phoneOperator = childExceptions?.["phone-operator"];
  check(
    isPlainObject(phoneOperator) &&
      Object.keys(phoneOperator).sort().join(",") ===
        ["profile", "definition", "guard", "modelOverride", "isolationOverride", "countsAsChild", "scope", "fileWrites", "authority"].sort().join(",") &&
      phoneOperator.profile === "phone-only" &&
      phoneOperator.definition === "Tools/CUELO_Phone_Bridge/agents/phone-operator.md" &&
      phoneOperator.guard === "isPhoneOperatorCall" &&
      phoneOperator.modelOverride === false &&
      phoneOperator.isolationOverride === false &&
      phoneOperator.countsAsChild === true &&
      phoneOperator.scope === "app-operation-only" &&
      phoneOperator.fileWrites === false &&
      isNonEmptyString(phoneOperator.authority),
    "phone-operator는 폰 앱 조작과 읽기 전용이며 모델과 격리 override 없이 child 예산에 포함돼야 한다.",
  );
  for (const role of ["maker"]) {
    check(knownRoles.has(role), `roles.set의 ${role}에 해당하는 agent/sop + agent/agents 정의가 없다.`);
  }
  // 은퇴한 역할이 정의 파일로 되살아나면 선택 가능한 child가 다시 늘어난다.
  const revived = retiredRoles.filter((role) => knownRoles.has(role));
  check(revived.length === 0, `은퇴한 역할 정의가 남아 있다: ${revived.join(", ")}`);
  const unexpected = [...knownRoles].filter((role) => !canonicalRoles.includes(role));
  check(unexpected.length === 0, `허용되지 않은 역할 정의가 있다: ${unexpected.sort().join(", ")}`);
  check(
    valueAt(policy, "roles.main.thinkingConfigPath") === "defaultThinkingLevel",
    'roles.main.thinkingConfigPath는 "defaultThinkingLevel"이어야 한다.',
  );
  // 2026-10-08 사용자 결정: Maker는 발주 selector의 `:auto`로 그 모델의 전체 단계를 오간다.
  check(
    valueAt(policy, "roles.maker.defaultThinkingLevel") === "auto" &&
      readAgentThinkingLevel("maker") === "auto",
    "Maker의 기본 추론은 auto여야 한다.",
  );
  const routing = isPlainObject(policy.routing) ? policy.routing : {};
  for (const mode of requiredRoutingModes) {
    check(isPlainObject(routing[mode]), `routing.${mode}가 없거나 객체가 아니다.`);
  }

  const taskBudget = valueAt(routing, "taskBudget");
  check(isPlainObject(taskBudget), "routing.taskBudget이 없거나 객체가 아니다.");
  const actualTaskBudgetKeys = isPlainObject(taskBudget)
    ? Object.keys(taskBudget).sort()
    : [];
  check(
    actualTaskBudgetKeys.join("\u0000") === [...taskBudgetKeys].sort().join("\u0000"),
    `routing.taskBudget의 키 집합이 다르다: ${actualTaskBudgetKeys.join(", ")}`,
  );
  const runtimeLimits = isPlainObject(taskBudget?.runtimeLimits)
    ? taskBudget.runtimeLimits
    : {};
  const actualRuntimeLimitKeys = Object.keys(runtimeLimits).sort();
  check(
    actualRuntimeLimitKeys.join("\u0000") ===
      [...taskBudgetRuntimeLimitKeys].sort().join("\u0000"),
    `routing.taskBudget.runtimeLimits의 키 집합이 다르다: ${actualRuntimeLimitKeys.join(", ")}`,
  );
  check(
    taskBudget?.redirectPreservesUsage === true,
    "routing.taskBudget.redirectPreservesUsage는 true여야 한다.",
  );
  check(
    taskBudget?.concurrencyIsSeparate === true,
    "routing.taskBudget.concurrencyIsSeparate는 true여야 한다.",
  );
  for (const [label, contract] of [
    [taskGuardSourcePath, runtimeTaskBudget],
    [taskGuardRulePath, ruleTaskBudget],
  ]) {
    if (contract === null) continue;
    for (const key of taskBudgetRuntimeLimitKeys) {
      check(
        runtimeLimits[key] === contract[key],
        `routing.taskBudget.runtimeLimits.${key}가 ${label}의 ${contract[key]}와 다르다.`,
      );
    }
    check(
      taskBudget?.cancelRefundLimit === contract.cancelRefundLimit,
      `routing.taskBudget.cancelRefundLimit가 ${label}의 ${contract.cancelRefundLimit}와 다르다.`,
    );
  }

  check(routing.routine?.default === true, "routing.routine.default는 true여야 한다.");

  // 검수 의무: integration-risk large 와 high-risk 는 검수를 잃을 수 없다. 검수 주체는 Main이다.
  const integrationRisk = valueAt(routing, "large.reviewRouting.integrationRisk") ?? {};
  const independentOnly = valueAt(routing, "large.reviewRouting.independentOnly") ?? {};
  check(integrationRisk.reviewRequired === true, "integration-risk large는 검수가 필수여야 한다.");
  check(isStringList(integrationRisk.triggers), "integration-risk large의 trigger 목록이 비었다.");
  check(independentOnly.reviewRequired === false, "independent-only large는 검수를 강제하지 않아야 한다.");
  check(routing["high-risk"]?.reviewRequired === true, "high-risk는 검수가 필수여야 한다.");
  check(isStringList(routing["high-risk"]?.triggers), "high-risk trigger 목록이 비었다.");

  // Main의 중간 검수 계약. 검수 주체가 사라진 자리를 이 계약이 대신하므로 owner·trigger·경계가
  // 모두 있어야 한다. 경계는 산문이 아니라 식별자 목록이므로 목록의 존재만 본다.
  const workerReview = valueAt(policy, "mainLane.workerReview");
  check(isPlainObject(workerReview), "mainLane.workerReview가 없거나 객체가 아니다.");
  check(
    workerReview?.owner === "main",
    'mainLane.workerReview.owner는 "main"이어야 한다(중간 검수는 Main이 소유한다).',
  );

  // 확정 delta는 owner가 Main에게 넘긴다. 이 전달자가 사라지면 "확정 변경분이 랜딩하면 검수한다"는
  // trigger는 문서에만 남고 실제로는 child의 terminal 결과까지 아무도 그 delta를 보지 않는다.
  const deliveryGuarantee = valueAt(policy, "mainLane.workerReview.deliveryGuarantee");
  check(
    isPlainObject(deliveryGuarantee),
    "mainLane.workerReview.deliveryGuarantee가 없거나 객체가 아니다.",
  );
  const actualGuaranteeKeys = isPlainObject(deliveryGuarantee)
    ? Object.keys(deliveryGuarantee).sort()
    : [];
  check(
    actualGuaranteeKeys.join("\u0000") === [...deliveryGuaranteeKeys].sort().join("\u0000"),
    `mainLane.workerReview.deliveryGuarantee의 키 집합이 다르다: ${actualGuaranteeKeys.join(", ")}`,
  );

  // 확정 delta 전달은 허용된 부모 알림이어야 한다.
  const parentNotifications = valueAt(policy, "mainLane.parentNotifications");
  const allowedNotifications = Array.isArray(parentNotifications?.allowedOnly)
    ? parentNotifications.allowedOnly
    : [];
  check(
    allowedNotifications.includes("confirmed-delta-landed"),
    'mainLane.parentNotifications.allowedOnly에 "confirmed-delta-landed"가 없다(owner가 넘기는 확정 delta는 허용된 알림이다).',
  );

  {
    const profiles = valueAt(policy, "routing.modelSelection.profiles");
    check(isPlainObject(profiles) && Object.keys(profiles).length > 0, "routing.modelSelection.profiles가 비어 있다.");
    check(isPlainObject(profiles) && Object.hasOwn(profiles, "LIGHT_SONNET") &&
      Object.hasOwn(profiles, "NORMAL_SONNET") &&
      Object.hasOwn(profiles, "LIGHT_DEEPSEEK") && Object.hasOwn(profiles, "LIGHT_TERRA") &&
      profiles.NORMAL_DEEPSEEK?.modelConfigPath === "modelRoles.implDeepSeekFlash" &&
      profiles.HARD_CODE_OPUS?.modelConfigPath === "modelRoles.makerHardCodeOpus" &&
      profiles.NORMAL_SONNET?.modelConfigPath === "modelRoles.implSonnet" &&
      profiles.NORMAL_OPUS?.modelConfigPath === "modelRoles.implOpus" &&
      valueAt(policy, "routing.modelSelection.defaultMakerModelConfigPath") === "modelRoles.implSonnet" &&
      valueAt(policy, "routing.swarmDefault.tiers.light") === "LIGHT_SONNET" &&
      valueAt(policy, "routing.swarmDefault.tiers.explorer") === "LIGHT_SONNET" &&
      valueAt(policy, "routing.swarmDefault.tiers.medium") === "NORMAL_SONNET" &&
      valueAt(policy, "routing.swarmDefault.tiers.routineUi") === "NORMAL_SONNET" &&
      valueAt(policy, "routing.swarmDefault.tiers.coupledImplementation") === "HARD_CODE_OPUS",
      "조사·단순 수정에는 LIGHT_SONNET, 일반 구현에는 NORMAL_SONNET, 결합 구현에는 HARD_CODE_OPUS를 지정해야 한다.");
    for (const [profile, entry] of Object.entries(isPlainObject(profiles) ? profiles : {})) {
      const where = `routing.modelSelection.profiles.${profile}`;
      check(
        isPlainObject(entry) && Object.keys(entry).sort().join(",") === "maxEffort,modelConfigPath,startEffort,workClass",
        `${where}는 modelConfigPath, workClass, startEffort와 maxEffort를 가져야 한다.`,
      );
      check(["NORMAL", "HARD"].includes(entry?.workClass), `${where}.workClass는 NORMAL 또는 HARD여야 한다.`);
      if (profile === "LIGHT_ASTRA" || profile === "LIGHT_TERRA" || profile === "LIGHT_SONNET") {
        check(entry?.modelConfigPath === (profile === "LIGHT_ASTRA" ? "modelRoles.implAstra" : profile === "LIGHT_SONNET" ? "modelRoles.implSonnet" : "modelRoles.implTerra") && entry?.workClass === "NORMAL" &&
          entry?.startEffort === "low" && entry?.maxEffort === "medium",
          `${where}는 NORMAL 작업이며 low 또는 medium만 허용한다.`);
      } else if (profile === "LIGHT_DEEPSEEK") {
        check(entry?.modelConfigPath === "modelRoles.implDeepSeekFlash" && entry?.workClass === "NORMAL" &&
          entry?.startEffort === "low" && entry?.maxEffort === "low", `${where}는 Flash low 고정이다.`);
      } else if (["COUPLED_ASTRA", "HARD_CODE_ASTRA", "REDESIGN_ASTRA"].includes(profile)) {
        const effort = profile === "COUPLED_ASTRA" ? "medium" : "high";
        check(entry?.modelConfigPath === "modelRoles.implAstra" && entry?.workClass === "HARD" &&
          entry?.startEffort === effort && entry?.maxEffort === effort, `${where}는 Astra ${effort} 고정이다.`);
      } else if (["NORMAL_DEEPSEEK", "NORMAL_SOL", "HARD_CODE_OPUS", "HARD_UI_OPUS"].includes(profile)) {
        check(entry?.startEffort === "high" && entry?.maxEffort === "high", `${where}는 high 고정이다.`);
      } else if (profile === "NORMAL_OPUS") {
        check(entry?.startEffort === "medium" && entry?.maxEffort === "high", `${where}는 medium에서 시작하고 상한은 high다.`);
      } else {
        check(["medium", "high"].includes(entry?.startEffort) && entry?.maxEffort === "xhigh",
          `${where}는 시작값으로 medium 또는 high를, 상한으로 xhigh를 써야 한다.`);
      }
    }
  }

  // 안전에 필요한 최소 member. 목록 자체가 있는지가 아니라 이 식별자들이 남아 있는지를 본다.
  for (const [path, members] of requiredPolicyMembers) {
    const value = valueAt(policy, path);
    const present = Array.isArray(value) ? new Set(value) : new Set();
    const missing = members.filter((member) => !present.has(member));
    check(missing.length === 0, `${path}에 필수 항목이 없다: ${missing.join(", ")}`);
  }

  // 권한·검수 주체 identity.
  for (const [path, expected] of criticalRoleIdentities) {
    check(valueAt(policy, path) === expected, `${path}는 "${expected}"여야 한다.`);
  }

  // 권한·승인·검수·증거 계약이 담기는 자리의 존재와 타입.
  for (const [path, shape] of requiredPolicyShapes) {
    const value = valueAt(policy, path);
    check(
      shape === "list" ? isStringList(value) : isNonEmptyString(value),
      `${path}가 없거나 ${shape === "list" ? "비지 않은 문자열 목록" : "비지 않은 문자열"}이 아니다.`,
    );
  }

  scanPolicyData(policy);
}

let concurrencyValue = null;
const rawConfig = readText(configPath);
if (rawConfig === "") {
  errors.push(`${configPath}: 파일이 비어 있다.`);
} else {
  try {
    concurrencyValue = readYamlScalarAtPath(rawConfig, expectedConcurrencyPath);
    check(
      Number.isSafeInteger(concurrencyValue) && concurrencyValue > 0,
      `${configPath}의 ${expectedConcurrencyPath}는 양의 정수여야 한다.`,
    );
  } catch (error) {
    errors.push(`${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 모델·effort 값 자체는 config.yml 이 정본이다. 여기서는 정책이 가리키는 경로가 실제로
  // 해석되는지만 본다. 값 비교는 `node patches/build-agents.mjs --check` 가 바이트로 한다.
  if (policy !== null) {
    for (const [locator, reference] of collectConfigReferences(policy)) {
      if (!isNonEmptyString(reference)) {
        check(false, `${locator}는 비지 않은 문자열 config 경로여야 한다: ${JSON.stringify(reference)}`);
        continue;
      }
      try {
        const value = readYamlScalarAtPath(rawConfig, reference);
        check(
          value !== null && value !== "",
          `${locator}가 가리키는 ${configPath}의 ${reference}가 비어 있다.`,
        );
      } catch (error) {
        check(false, `${locator}가 가리키는 ${reference}를 ${configPath}에서 해석하지 못했다: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    check(
      readYamlScalarAtPath(rawConfig, valueAt(policy, "roles.main.autoThinkingFloorConfigPath")) === valueAt(policy, "roles.main.autoThinkingFloor"),
      "레거시 Main Auto 하한 설정은 roles.main.autoThinkingFloor와 일치해야 한다.",
    );
    // 위임 역할의 모델 정본은 config.yml 이다. 위 `*ConfigPath` 해석 검사가 그것을 덮는다.
  }


  // 2026-11-29 사용자 결정: 경량화(11-28)로 꺼졌다가 되살린 todo 안내·한국어 답변 가드와, 재읽기 참조 확장은
  // 켜진 채로 둔다(할 일 목록 누락과 번역되지 않은 영어 답변이 다시 나오지 않게).
  // Read the whole block up to the next top-level key: comments, blank lines, quotes, trailing comments,
  // column-0 items and a flow list must not hide an entry.
  const unquote = (value) => value.trim().replace(/^(["'])(.*)\1$/, "$2");
  const stripComment = (line) => line.replace(/(^|\s)#.*$/, "").trimEnd();
  const disabled = [];
  let inDisabled = false;
  for (const raw of rawConfig.split(/\r?\n/)) {
    const line = stripComment(raw);
    const key = /^disabledExtensions:\s*(.*)$/.exec(line);
    if (key) {
      inDisabled = true;
      const flow = /^\[(.*)\]$/.exec(key[1].trim());
      if (flow) disabled.push(...flow[1].split(",").map(unquote).filter(Boolean));
      continue;
    }
    if (!inDisabled || line.trim() === "") continue;
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (item) { disabled.push(unquote(item[1])); continue; }
    if (/^\S/.test(line)) inDisabled = false;
  }
  for (const id of ["read-dedupe", "todo-nudge", "korean-reply-guard"]) {
    check(!disabled.includes(`extension-module:${id}`), `${configPath}의 disabledExtensions에 ${id}가 들어 있다(켜 둬야 하는 확장).`);
  }
  try {
    check(readYamlScalarAtPath(rawConfig, "todo.reminders") !== false, `${configPath}의 todo.reminders는 false가 아니어야 한다.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.endsWith("를 찾지 못했다.")) errors.push(`${configPath}: ${message}`);
  }
}

// 금지 목록만으로는 새로 생긴 도구가 조용히 통과한다. 승인된 도구 밖은 전부 거부한다. 모델 변종은
// family의 승인 목록을 그대로 쓰므로, 목록을 늘리지 않고도 같은 권한 경계가 적용된다.
for (const role of knownRoles) {
  const allowed = roleToolAllowlists[role];
  check(
    Array.isArray(allowed),
    `${role}의 승인된 도구 목록이 없다(resource: roleToolAllowlists).`,
  );
  if (!Array.isArray(allowed)) continue;
  const tools = readAgentTools(role);
  check(tools !== null, `agent/agents/${role}.md에 tools 머리말이 없다.`);
  if (tools === null) continue;
  const extra = tools.filter((tool) => !allowed.includes(tool));
  check(
    extra.length === 0,
    `${role}의 도구(${extra.join(", ")})는 이 역할에 승인된 목록(${allowed.join(", ")}) 밖이다.`,
  );
}
if (policy !== null) {
  for (const [role, path] of policyToolContracts) {
    const declared = valueAt(policy, path);
    const tools = knownRoles.has(role) ? readAgentTools(role) : null;
    check(
      isStringList(declared) &&
        tools !== null &&
        declared.length === tools.length &&
        declared.every((tool, index) => tool === tools[index]),
      `${path}의 도구 목록이 agent/agents/${role}.md의 tools와 다르다.`,
    );
  }
}

const result = {
  ok: errors.length === 0,
  checks: checkCount,
  concurrency: {
    path: expectedConcurrencyPath,
    value: concurrencyValue,
  },
  ...(errors.length === 0 ? {} : { errors }),
};

if (requestedJson) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (result.ok) {
  process.stdout.write(
    `하네스 정책 일치 (${checkCount}개 검사; ${expectedConcurrencyPath}=${concurrencyValue}).\n`,
  );
} else {
  process.stderr.write(`하네스 정책 드리프트 (${errors.length}건):\n`);
  for (const error of errors) process.stderr.write(`- ${error}\n`);
}

if (!result.ok) process.exitCode = 1;
