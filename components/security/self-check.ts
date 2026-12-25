/** Things only the operator can answer about a service. Nothing here is verified by the app, so there is no score. */

export const ANSWERS = [
  { id: "yes", label: "예" },
  { id: "no", label: "아니요" },
  { id: "unsure", label: "모르겠음" },
  { id: "na", label: "해당 없음" },
] as const;

export type Answer = (typeof ANSWERS)[number]["id"];

export interface Question {
  id: string;
  ask: string;
  /** When 「해당 없음」 is an honest answer; without it the question applies to every service. */
  na?: string;
  /** Where to look when the answer is 「모르겠음」. */
  find: string;
  /** What to do when the answer is 「아니요」. */
  fix: string;
}

export const QUESTIONS: readonly Question[] = [
  {
    id: "updates",
    ask: "서버와 서비스에 쓰는 프로그램의 보안 업데이트를 모두 적용했나요?",
    find: "호스팅 관리 화면에서 업데이트 알림을 확인하세요. 직접 관리하지 않는다면 담당자에게 밀린 보안 업데이트가 있는지 물어보세요.",
    fix: "복구할 수 있도록 백업한 뒤 보안 업데이트를 적용하세요. 긴급 업데이트는 정기 점검일까지 미루지 마세요.",
  },
  {
    id: "exposure",
    ask: "데이터베이스나 시험용 사이트처럼 내부에서만 쓰는 서비스는 외부 접속을 막아 두었나요?",
    find: "호스팅 관리 화면의 방화벽 설정에서 누구나 접속할 수 있는 항목을 확인하세요. 직접 볼 수 없으면 관리 업체에 목록을 요청하세요.",
    fix: "쓰지 않는 서비스는 끄고, 필요한 것은 회사나 담당자의 접속만 허용하도록 바꾸세요.",
  },
  {
    id: "admin",
    ask: "관리자 화면은 정해진 사람만 들어갈 수 있고, 비밀번호 말고 휴대폰 인증 같은 확인을 한 번 더 하나요?",
    na: "관리자 화면이 없을 때",
    find: "서비스의 관리자 계정 목록과 로그인 설정(2단계 인증)을 확인하세요.",
    fix: "담당자를 확인한 뒤 불필요한 관리자 권한을 거두고 2단계 인증을 켜세요.",
  },
  {
    id: "privilege",
    ask: "클라우드 계정, 외부 서비스 연결 키, 데이터베이스 계정에는 꼭 필요한 권한만 주었나요?",
    na: "클라우드, 연결 키, 데이터베이스를 쓰지 않을 때",
    find: "클라우드의 권한 설정과 외부 서비스의 키 관리 화면, 데이터베이스 사용자 목록에서 「전체 권한」이나 「관리자」로 된 항목을 찾아보세요.",
    fix: "서비스가 실제로 하는 일에 필요한 권한만 남기고, 안 쓰는 키는 폐기하세요. 바꾼 뒤에는 서비스가 정상인지 확인하세요.",
  },
  {
    id: "account",
    ask: "코드를 보관하는 계정(GitHub 등)에 다른 곳과 다른 비밀번호를 쓰고 2단계 인증을 켰나요?",
    na: "직접 관리하는 코드가 없을 때",
    find: "GitHub에서는 Settings의 「Password and authentication」에서 2단계 인증 여부를 확인하세요.",
    fix: "다른 사이트와 같은 비밀번호는 바꾸고 2단계 인증을 켜세요. 안 쓰는 기기와 앱의 접근 권한도 거두세요.",
  },
  {
    id: "devices",
    ask: "개발에 쓰는 컴퓨터는 최신 상태이고, 비밀번호와 접속 키를 코드나 대화방에 적어 두지 않나요?",
    na: "직접 개발하거나 수정하지 않을 때",
    find: "컴퓨터의 업데이트 화면을 확인하고, 코드 저장소와 업무 대화방에서 비밀번호나 키를 주고받은 적이 있는지 담당자에게 확인하세요.",
    fix: "컴퓨터를 업데이트하고 화면 잠금을 켜세요. 노출된 비밀번호와 키는 지우는 것만으로 부족하니 새로 발급해 바꾸세요.",
  },
];

export type Answers = Readonly<Record<string, Answer>>;

/** Only answers a question still offers are kept; anything else in storage reads as unanswered, never as 「예」. */
export function readAnswers(kept: unknown): Answers {
  if (!kept || typeof kept !== "object") return {};
  const answers: Record<string, Answer> = {};
  for (const question of QUESTIONS) {
    const value = (kept as Record<string, unknown>)[question.id];
    const answer = ANSWERS.find((item) => item.id === value)?.id;
    if (answer && (answer !== "na" || question.na)) answers[question.id] = answer;
  }
  return answers;
}

/** A single key per question prevents two tabs changing different answers from overwriting each other. */
export function savedAnswers(storage: Pick<Storage, "getItem">, key: string): Answers {
  const original = storage.getItem(key);
  let saved: Answers = {};
  if (original) {
    try {
      saved = readAnswers(JSON.parse(original));
    } catch {
      // A malformed older record must not hide newer individual answers.
    }
  }
  return readAnswers(Object.fromEntries(QUESTIONS.map(({ id }) => [id, storage.getItem(`${key}.${id}`) ?? saved[id]])));
}

export function tally(answers: Answers): Record<Answer | "open", number> {
  const counts = { yes: 0, no: 0, unsure: 0, na: 0, open: 0 };
  for (const question of QUESTIONS) counts[answers[question.id] ?? "open"] += 1;
  return counts;
}
