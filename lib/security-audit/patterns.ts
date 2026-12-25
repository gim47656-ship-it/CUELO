/** Personal data and secret patterns. Everything returned for display is masked. */

export interface Match {
  kind: string;
  label: string;
  count: number;
  sample: string;
}

interface PiiPattern {
  kind: string;
  label: string;
  /** One occurrence is already serious. */
  grave: boolean;
  pattern: RegExp;
  accept?: (value: string) => boolean;
  mask: (value: string) => string;
}

function distinct(text: string, pattern: RegExp, accept: (value: string) => boolean = () => true): string[] {
  const found = new Set<string>();
  for (const [value] of text.matchAll(pattern)) if (accept(value)) found.add(value);
  return [...found];
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

const PII: PiiPattern[] = [
  {
    kind: "resident_number", label: "주민등록번호", grave: true,
    pattern: /(?<!\d)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-[1-8]\d{6}(?!\d)/g,
    mask: (value) => `${value.slice(0, 2)}****-*******`,
  },
  {
    kind: "card_number", label: "카드번호", grave: true,
    pattern: /(?<!\d)\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?!\d)/g,
    accept: (value) => luhn(value.replace(/\D/g, "")),
    mask: (value) => `****-****-****-${value.slice(-4)}`,
  },
  {
    kind: "password_hash", label: "비밀번호 해시", grave: true,
    pattern: /\$(?:2[aby]\$\d{2}\$[./A-Za-z0-9]{53}|argon2(?:id|i|d)\$[^\s"']{20,})/g,
    mask: (value) => `${value.slice(0, 7)}…`,
  },
  {
    kind: "phone", label: "휴대전화 번호", grave: false,
    pattern: /(?<!\d)01[016789]-?\d{3,4}-?\d{4}(?!\d)/g,
    mask: (value) => `${value.slice(0, 3)}-****-**${value.slice(-2)}`,
  },
  {
    kind: "email", label: "이메일", grave: false,
    pattern: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,24}/g,
    // Image names with an @2x suffix look like addresses.
    accept: (value) => !/\.(?:png|jpe?g|gif|svg|webp|css|js)$/i.test(value),
    mask: (value) => `${value.slice(0, Math.min(2, value.indexOf("@") - 1))}***${value.slice(value.indexOf("@"))}`,
  },
];

export function findPii(text: string): Array<Match & { grave: boolean }> {
  return PII.flatMap(({ kind, label, grave, pattern, accept, mask }) => {
    const values = distinct(text, pattern, accept);
    return values.length ? [{ kind, label, grave, count: values.length, sample: mask(values[0]) }] : [];
  });
}

const SECRETS: Array<{ kind: string; label: string; pattern: RegExp }> = [
  { kind: "private_key", label: "개인키", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----(?:\s|\\n)*[A-Za-z0-9+/=]{20,}/g },
  { kind: "aws_key", label: "AWS 액세스 키", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "github_token", label: "GitHub 토큰", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { kind: "ai_key", label: "AI 서비스 API 키", pattern: /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g },
  { kind: "stripe_key", label: "Stripe 비밀키", pattern: /\b[sr]k_live_[A-Za-z0-9]{20,}\b/g },
  { kind: "slack_token", label: "Slack 토큰", pattern: /\bxox[abprs]-[A-Za-z0-9-]{20,}/g },
  { kind: "npm_token", label: "npm 토큰", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "db_url", label: "비밀번호가 든 DB 주소", pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/@"'`]{1,64}:[^\s@"'`$<{]{4,128}@[^\s"'`]{1,256}/g },
];
const PLACEHOLDER = /example|placeholder|change.?me|your[-_]|xxxx|dummy|localhost|127\.0\.0\.1/i;

export function findSecrets(text: string): Match[] {
  return SECRETS.flatMap(({ kind, label, pattern }) => {
    const values = distinct(text, pattern, (value) => !PLACEHOLDER.test(value));
    if (!values.length) return [];
    const sample = kind === "private_key" ? "PRIVATE KEY 블록" : `${values[0].slice(0, 6)}…(${values[0].length}자)`;
    return [{ kind, label, count: values.length, sample }];
  });
}

/** For anything written to disk that a server or tool worded: hides personal data, keys and the given values. */
export function maskSensitive(text: string, values: readonly string[] = []): string {
  let masked = text;
  for (const value of values) masked = masked.replaceAll(value, "(가림)");
  for (const { pattern, accept, mask } of PII) masked = masked.replace(pattern, (value) => (accept && !accept(value) ? value : mask(value)));
  for (const { pattern } of SECRETS) masked = masked.replace(pattern, "(가림)");
  return masked;
}
