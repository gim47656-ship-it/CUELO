import { checksForMode, type AccessControlInput, type SecurityScope } from "@/lib/security-audit/types";

export interface FormState {
  scope: SecurityScope;
  /** Keep what is being typed until the user saves. */
  targets: string;
  outOfScope: string;
  piiPaths: string;
  rate: string;
  methodChosen: boolean;
  privateGranted: boolean;
  /** On disk [] means all. An explicit [] here means the user just unticked the last item. */
  editedChecks: string[] | null;
  attested: boolean;
  approved: boolean;
  headerA: string;
  headerB: string;
  urls: string;
}

export const lines = (text: string) => [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
const LOOPBACK = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** Bare hostnames use HTTPS, except for an explicitly local development server. */
function address(value: string, localHttp = false): URL | null {
  if (!value || /[\\\s\p{Cc}]/u.test(value) || value.startsWith("/")) return null;
  const explicit = /^https?:\/\/[^/]/i.test(value);
  if (!explicit && (/^[a-z][a-z\d+.-]*:(?!\d+(?:\/|$))/i.test(value) || value.includes("://"))) return null;
  const text = explicit ? value : `https://${value}`;
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.username || url.password) return null;
  // Reparse so that an explicit port 443 is not lost during the protocol change.
  return !explicit && localHttp && LOOPBACK.test(url.hostname) ? new URL(`http://${value}`) : url;
}

const isLocal = (value: string) => LOOPBACK.test(address(value)?.hostname ?? "");
const allLocal = (targets: string[]) => targets.length > 0 && targets.every(isLocal);
const loginDestination = (url: URL | null) => url && (url.protocol === "https:" || LOOPBACK.test(url.hostname));

export const emptyApproval = { approved: false, headerA: "", headerB: "", urls: "" };

export function formFromScope(scope: SecurityScope, exists: boolean): FormState {
  return {
    scope, targets: scope.targets.join("\n"), outOfScope: scope.out_of_scope.join("\n"), piiPaths: scope.pii_paths.join("\n"),
    rate: String(scope.rate_limit_rps), methodChosen: exists, privateGranted: scope.allow_private && !allLocal(scope.targets),
    editedChecks: null, attested: false, ...emptyApproval,
  };
}

export function withTargets(form: FormState, targets: string): FormState {
  const { scope } = form;
  const { method } = scope.authorization;
  const local = allLocal(lines(targets));
  const follows = !form.methodChosen || method === "local_workspace" || (local && method === "well_known");
  return {
    ...form, ...emptyApproval, targets, attested: false,
    scope: {
      ...scope, allow_private: local || form.privateGranted,
      authorization: { ...scope.authorization, method: follows ? (local ? "local_workspace" : "manual") : method },
    },
  };
}

/** One plan for the preview, the save button and the submit handler. No sign-in details in `scope`. */
export function formPlan(form: FormState, origin: string) {
  const { scope, editedChecks } = form;
  const allowed = editedChecks ?? (scope.allowed_checks.length ? scope.allowed_checks : checksForMode("active"));
  const available = checksForMode(scope.mode);
  const selected = available.filter((id) => allowed.includes(id));
  const targets = lines(form.targets);
  const excluded = lines(form.outOfScope);
  const paths = lines(form.piiPaths);
  const rate = Number(form.rate);
  const local = allLocal(targets);
  const problem = () => {
    if (!targets.length) return "점검할 주소를 고르거나 적어 주세요.";
    if (targets.length > 10) return "점검할 서비스 주소는 한 번에 10개까지 적어 주세요.";
    if (paths.length > 50) return "개인정보 확인 경로는 50개까지 적어 주세요.";
    if ([...targets, ...excluded].some((value) => /[?#]/.test(value) || !address(value))) return "점검할 주소와 제외할 주소는 로그인 정보, ? 또는 #이 없는 웹 주소로 적어 주세요.";
    if (paths.some((path) => !/^\/(?!\/)[^?#]*$/.test(path))) return "개인정보 확인 경로는 /로 시작하고 ?와 #이 없어야 합니다.";
    if (!selected.length) return "고급 설정에서 이 방식으로 점검할 항목을 하나 이상 골라 주세요.";
    if (!(rate >= 0.1 && rate <= 20)) return "고급 설정에서 초당 요청 수를 0.1에서 20 사이로 정해 주세요.";
    if (!scope.allow_private && targets.some(isLocal)) return "로컬 서버를 점검하려면 고급 설정에서 내부망 주소를 허용해 주세요.";
    if (scope.authorization.method === "local_workspace" && !local) return "공개 주소가 있습니다. 고급 설정에서 소유 확인 방법을 바꿔 주세요.";
    if (scope.authorization.method === "manual" && !form.attested) return "내 사이트가 맞는지 확인 표시를 해 주세요.";
    return null;
  };
  const cannotSave = problem();
  const needsAccounts = scope.mode === "active" && selected.includes("access_control");
  const urls = lines(form.urls);
  const loginProblem = () => {
    if (!needsAccounts) return null;
    if (!loginDestination(address(origin))) return "로그인 정보를 보내려면 CUELO를 HTTPS나 localhost로 열어 주세요.";
    if (!form.headerA.trim()) return "테스트 계정 A의 로그인 정보를 넣어 주세요.";
    if (targets.length > 1) return "로그인한 화면을 점검할 때는 점검할 주소를 하나만 골라 주세요.";
    if (!loginDestination(address(targets[0], true))) return "로그인 정보는 HTTPS 주소에만 보낼 수 있습니다. localhost와 루프백 IP는 HTTP도 됩니다.";
    if (form.headerA.trim() === form.headerB.trim()) return "서로 다른 테스트 계정의 로그인 정보를 넣어 주세요.";
    if (!form.headerB.trim() && urls.length) return "B 계정의 로그인 정보도 넣어 주세요. 계정 하나로 점검하려면 자료 주소를 비워 주세요.";
    if (form.headerB.trim() && !urls.length) return "B 계정의 자료 주소를 적어 주세요. 계정 하나로 점검하려면 B 계정을 비워 주세요.";
    if (urls.length > 20) return "B 계정의 자료 주소는 20개까지 적어 주세요.";
    if (urls.some((value) => !loginDestination(address(value)))) return "자료 주소에서 로그인 정보를 빼고 HTTPS 주소를 적어 주세요. localhost와 루프백 IP는 HTTP도 됩니다.";
    return null;
  };
  const cannotApprove = cannotSave ?? loginProblem();
  const missing = cannotApprove ?? (scope.mode === "active" && !form.approved ? "보낼 요청을 확인하고 승인해 주세요." : null);
  // The server has always interpreted saved bare hosts as HTTPS, including loopback.
  const normalize = (values: string[], saved: string[]) => values.map((value) =>
    saved.includes(value) || /^https?:\/\//i.test(value) ? value : address(value, true)!.href);
  const toSave: SecurityScope | null = cannotSave ? null : {
    ...scope, targets: normalize(targets, scope.targets), out_of_scope: normalize(excluded, scope.out_of_scope), pii_paths: paths,
    rate_limit_rps: rate, allowed_checks: editedChecks ?? scope.allowed_checks,
  };
  const accessControl: AccessControlInput | undefined = needsAccounts && !missing ? {
    headerA: form.headerA, headerB: form.headerB, urls: urls.map((value) => address(value)!.href), walkSignedIn: true,
  } : undefined;
  return { available, allowed, selected, local, toSave, needsAccounts, urls, cannotApprove, missing, accessControl };
}
