// Generated from Tools/OMP_Global_Config/agent/extensions/lib/company-mask.ts by bin/sync-harness-contracts.mjs. Edit the source, then rerun the script.
/**
 * Company mode: hides credentials, personal data and registered names in what leaves for an outside
 * model, and puts the real values back in what comes home. Files and transcripts on this PC keep the
 * real text. A hidden value becomes `[[KIND-XXXXX]]`, always the same one for the same value, so the
 * provider's prompt cache keeps matching and an edit that copies the placeholder writes the original.
 *
 * The app imports a generated copy (bin/sync-harness-contracts.mjs), so state shared by both copies
 * lives on globalThis and this file has no relative imports.
 */
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CREDENTIAL_PATTERNS } from "@oh-my-pi/pi-coding-agent/secrets/patterns";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getProviderHooks, type ProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import * as builtins from "@oh-my-pi/pi-ai/providers/register-builtins";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getAgentDir } from "@oh-my-pi/pi-utils";

export const COMPANY_MODE_FILE = "cuelo-company-mode.json";

type Kind = "PASSWORD" | "SECRET" | "PHONE" | "EMAIL" | "RRN" | "BIZNO" | "PERSON" | "COMPANY";

interface State {
  /** `mtimeMs` of the settings file this state was read from; undefined before the first read. */
  stamp?: number;
  enabled: boolean;
  salt: string;
  words: string[];
  wordPattern?: RegExp;
  /** Placeholder -> hidden value, for every value hidden since this process started. */
  values: Map<string, string>;
  /** Credentials found by their context; hidden from then on wherever they appear alone. */
  credentials: Map<string, string>;
  /** Company names found by their legal form -> placeholder, hidden from then on without it too. */
  names: Map<string, string>;
  /** Text -> what was sent for it. Two generations: what the last requests did not use is dropped. */
  sent: Map<string, string>;
  older: Map<string, string>;
  /** Digests of images that are masked, or that the user has been told about. */
  images: Set<string>;
  /** Request bodies already masked, so a second hook on the same request passes them on. */
  clean: WeakSet<object>;
  /** Provider hooks this module installed. */
  hooks: Map<string, NonNullable<ProviderHooks["stream"]>>;
}

const STATE = Symbol.for("cuelo.companyMask");
const shared = globalThis as { [STATE]?: State };
const state: State = shared[STATE] ??= {
  enabled: false, salt: "", words: [], values: new Map(), credentials: new Map(), names: new Map(), sent: new Map(), older: new Map(), images: new Set(), clean: new WeakSet(), hooks: new Map(),
};

// ── Settings ─────────────────────────────────────────────────────────────────

/** Whether company mode is on. One `stat` per call; the file is read again only after it changed. */
export function companyModeOn(): boolean {
  const file = join(getAgentDir(), COMPANY_MODE_FILE);
  const stamp = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (stamp === state.stamp) return state.enabled;
  const saved = stamp ? JSON.parse(readFileSync(file, "utf8")) as { enabled?: unknown; salt?: unknown; words?: unknown } : {};
  state.stamp = stamp;
  state.enabled = saved.enabled === true;
  state.salt = typeof saved.salt === "string" ? saved.salt : "";
  state.words = Array.isArray(saved.words) ? saved.words.filter((word) => typeof word === "string" && word.length >= 2) : [];
  state.wordPattern = state.words.length === 0 ? undefined
    : new RegExp([...state.words].sort((a, b) => b.length - a.length).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")).join("|"), "giu");
  state.sent.clear();
  state.older.clear();
  // Names stay restorable after a restart, before the text that holds them is read again.
  for (const word of state.words) for (const form of [word, word.toUpperCase(), word.toLowerCase()]) placeholder("COMPANY", form);
  return state.enabled;
}

const PLACEHOLDER = /\[\[(PASSWORD|SECRET|PHONE|EMAIL|RRN|BIZNO|PERSON|COMPANY)-[A-Z2-7]{5,}\]\]/g;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** With `base`, the code starts like that of `base`, so the model can tell that the two belong together. */
function placeholder(kind: Kind, value: string, base?: string): string {
  const code = (text: string, length: number) => Array.from(createHmac("sha256", state.salt).update(text).digest().subarray(0, length), (byte) => BASE32[byte & 31]).join("");
  for (let length = 5; ; length++) {
    const token = `[[${kind}-${base === undefined ? code(value, length) : code(base, 5) + code(value, length - 2)}]]`;
    const taken = state.values.get(token);
    if (taken === undefined) state.values.set(token, value);
    if (taken === undefined || taken === value) return token;
  }
}

// ── Rules ────────────────────────────────────────────────────────────────────

/** Hides the `value` group of a match. `keep`, before it, and the rest of the match stay. */
interface Rule {
  kind: Kind;
  /** Cheap test that spares most text the pattern. */
  probe: RegExp;
  pattern: RegExp;
  accept?(value: string, text: string, at: number, keep: string): boolean;
}

/** The names a secret goes by. The public key token of a .NET assembly is not one. */
const SECRET_NAME = String.raw`(?:pass(?:word|wd|phrase)|pwd|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key|(?:auth|access|refresh|session)[_-]?token|client[_-]?secret|private[_-]?key|(?<!publicKey)token)(?:[_-]?(?:value|str|old|new|dev|test|prod|\d{1,3}))?`;
const NAME_PROBE = /pass|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key/i;
/** Masks, templates, keywords, and the code between two literals: `"Password=" + pw + ";"`, `"Password="+pw+";"`. */
const NOT_A_VALUE = /^(?:[*•.\-_xX]+|<.*|\{.*|\$.*|%.*|#\{.*|\[\[.*|["'\s]+[&+]\s*[\w.$()[\]]+\s*[&+]["'\s]*|[&+][a-z_.()]+[&+]|your[-_].*|null|none|undefined|true|false|string|text|required|optional)$/i;
const LABEL = /비밀번호|암호|패스워드|입력|확인|필수|하세요|주세요|니다|\b(?:enter|required|must|invalid|your|forgot|confirm)\b/i;

/** Whether a literal beside a secret's name is the secret itself, not a label, field name or template. */
function isSecret(value: string, name: string): boolean {
  if (NOT_A_VALUE.test(value)) return false;
  // `비밀번호를 입력하세요` is a label; any other words beside a password's name are the password.
  if (/\s|[가-힣ㄱ-ㆎ]/.test(value) && (!/pass|pwd/i.test(name) || (LABEL.test(value) && !/[\d!@#$%^&*]/.test(value)))) return false;
  if (/pass|pwd|token|secret|api[_-]?key|credential/i.test(value) && !/\d/.test(value)) return false;
  // Any password counts, however short. Tokens and keys have a shape; `tokenType: "bearer"` has none.
  return /pass|pwd/i.test(name) || (value.length >= 8 && /\d/.test(value) && /[a-z]/i.test(value)) || value.length >= 24;
}

const CONNECTION_PART = /(?:^|;)\s*(?:server|data source|addr(?:ess)?|host|driver|provider|dsn|database|initial catalog|user ?id|uid|user(?:name)?|port|integrated security|persist security info|trustservercertificate|encrypt)\s*=/i;

/** `Password=` counts inside a connection string: beside its other keys, or first in its own literal. */
function inConnectionString(_value: string, text: string, at: number): boolean {
  const from = Math.max(...['"', "'", "\n", ">"].map((edge) => text.lastIndexOf(edge, at - 1))) + 1;
  const before = text.slice(Math.max(from, at - 1000), at);
  const after = /^[^"'\n<]{0,1000}/.exec(text.slice(at, at + 1000))![0];
  return CONNECTION_PART.test(before) || CONNECTION_PART.test(after) || (/["']/.test(text[from - 1] ?? "") && /^\s*(?:password|pwd)/i.test(before));
}

const checksum = (digits: string, weights: readonly number[]) => weights.reduce((sum, weight, index) => sum + weight * Number(digits[index]), 0);

function isBusinessNumber(value: string): boolean {
  const digits = value.replaceAll("-", "");
  return (10 - (checksum(digits, [1, 3, 7, 1, 3, 7, 1, 3, 5]) + Math.floor(Number(digits[8]) * 5 / 10)) % 10) % 10 === Number(digits[9]);
}

/** A date and a century digit. Thirteen bare digits are often a barcode, so those must pass the old check digit too. */
function isResidentNumber(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  const month = Number(digits.slice(2, 4)), day = Number(digits.slice(4, 6));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  return digits.length < value.length || (11 - checksum(digits, [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5]) % 11) % 10 === Number(digits[12]);
}

const NOT_A_DOMAIN = /@(?:[\w-]+\.)*example\.|^(?:git|noreply|no-reply)@|\.(?:png|jpe?g|gif|svg|webp|ico|js|mjs|cjs|ts|tsx|jsx|css|json|md|py|vb|cs|html?|xml|ya?ml|tgz|zip|service|socket|timer|target)$/i;
const SURNAME = "김이박최정강조윤장임한오서신권황안송류유전홍고문양손배백허남심노하곽성차주우구민진지엄채원천방공현함변염추도석선설마길연위표명기반왕금옥육맹제탁국";
const PERSON_LABEL = "담당자|설계자|검토자|작성자|승인자|확인자|제도자|대표자|대표이사|성명";

/** The patterns an OCR reader can use too: no lookbehind of varying width, whole match hidden. */
export const PERSONAL_PATTERNS = {
  PHONE: String.raw`(?:\+82[- ]?|0)1[016789][-. ]?\d{3,4}[-. ]?\d{4}(?!\d)|(?:\+82[- ]?|0)(?:2|3[1-3]|4[1-4]|5[1-5]|6[1-4]|70)(?:-|\) ?)\d{3,4}-\d{4}(?!\d)`,
  EMAIL: String.raw`[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,5}[A-Za-z]{2,10}(?![A-Za-z0-9-])`,
  RRN: String.raw`\d{6}[- ]?[1-8]\d{6}(?!\d)`,
  BIZNO: String.raw`\d{3}-\d{2}-\d{5}(?!\d)`,
} as const;
const whole = (source: string) => new RegExp(String.raw`(?<![\w.+-])(?<value>${source})`, "g");

const KOREAN_FORM = /\([주유]\)|㈜|(?:주식|유한)회사/;
const PARTICLE = "(?:에서는|에서|에게|으로|까지|부터|이나|이라|[은는이가을를의에와과로도만])";
/** Words that stand beside a legal form without being a name: `주식회사 설립`, `해당 주식회사`, `근무시간(주)`. */
const NOT_A_COMPANY = /^(?:설립|형태|전환|대표|대표이사|이사|이사회|정관|등기|법인|또는|그리고|이나|이라|(?:에서|에게|으로|까지|부터)[는도만의]?|담당|담당자|귀중|직원|주주|표기|이름|명칭|상호|우리|저희|해당|모든|일반|어떤|이런|그런|다른|비상장|상장|회사명|업체명|고객사|납품처|거래처|참고|참조|의견|무시|제외|포함|생략|\d+.?)$|(?:시간|일수|횟수|수량|단위|기간|근무|납기)$/;
/** Makers whose names tell the model which SDK, controller or sensor is meant, and the name in many licences. */
const PUBLIC_MAKER = /^(?:(?:Vendor|Supplier|Maker|Manufacturer|Company|Publisher|Author|Customer|Brand) )?(?:Microsoft|Google|Apple|Amazon|Meta|Intel|NVIDIA|AMD|Advanced Micro|Qualcomm|Realtek|Oracle|IBM|International Business|Adobe|Autodesk|OpenAI|Anthropic|GitHub|Cloudflare|JetBrains|Canonical|Red Hat|Siemens|Mitsubishi|Keyence|Cognex|Omron|Panasonic|Fanuc|Rockwell|Schneider|Beckhoff|Basler|MVTec|SICK|Yaskawa|Advantech|Creative Commons)\b/i;
const bareCompany = (value: string) => value.replace(/\([주유]\)|㈜|(?:주식|유한)회사|(?:,? Co\.?)?,? ?\b(?:Ltd|Inc|Corp|Corporation|LLC|GmbH)\b\.?$/gi, "").trim();

/** A name with a legal form that is not registered, public or part of a path. */
function isCompany(value: string, text: string, at: number): boolean {
  const name = bareCompany(value);
  // A registered name is hidden by itself, so it reads the same with and without its legal form.
  return name.length >= 2 && !NOT_A_COMPANY.test(name) && !PUBLIC_MAKER.test(name) && !(state.wordPattern && name.search(state.wordPattern) >= 0) &&
    !/[_$@#]/.test(text[at - 1] ?? "") && !/[_$]/.test(text[at + value.length] ?? "") &&
    !/(?:^|[\s"'`(=])[a-z][\w.-]*\/$/.test(text.slice(Math.max(0, at - 40), at)) && !inPath(text, at, at + value.length);
}

const RULES: readonly Rule[] = [
  ...CREDENTIAL_PATTERNS.map(({ source, flags = "", literalPrefixes = [] }): Rule => ({
    kind: "SECRET", probe: new RegExp(literalPrefixes.join("|"), flags), pattern: new RegExp(`(?<value>${source})`, `${flags}g`),
  })),
  // Password=...;  Pwd=...  in SQL and ODBC connection strings
  {
    kind: "PASSWORD", probe: /(?:password|pwd)\s*=/i, accept: inConnectionString,
    pattern: new RegExp(String.raw`(?<keep>\b(?:password|pwd)\s*=\s*)(?<value>[^;"'\\\s<>{}&%$[][^;"'\n<>\\]{0,200})`, "gi"),
  },
  // Password="a b";  Pwd='...'  there, quoted because of spaces or semicolons
  {
    kind: "PASSWORD", probe: /(?:password|pwd)\s*=\s*\\?["']/i,
    accept: (value, text, at, keep) => !NOT_A_VALUE.test(value) &&
      (CONNECTION_PART.test(text.slice(Math.max(0, at - 400), at - keep.length)) || /^\\?["']+\s*;/.test(text.slice(at + value.length, at + value.length + 5))),
    pattern: new RegExp(String.raw`(?<keep>\b(?:password|pwd)\s*=\s*\\?(?<quote>""(?=[^",;\s)]|;[^\s"=]+"")|["']))(?<value>(?:(?!\\?\k<quote>)[^\n"]){1,200})(?=\\?\k<quote>)`, "gi"),
  },
  // name = "..."  in VB.NET, C#, SQL, JSON, YAML, XML attributes
  {
    kind: "PASSWORD", probe: NAME_PROBE, accept: (value, _text, _at, keep) => isSecret(value, keep),
    pattern: new RegExp(String.raw`(?<keep>${SECRET_NAME}(?:\\?["'])?[\])]?\s*(?:As\s+String\s*)?(?::\s*string\s*)?(?:=>|:=|=|:)\s*[@$N]?\\?(?<quote>["']))(?<value>(?:(?!\\?\k<quote>)[^\n]){1,200})(?=\\?\k<quote>)`, "gi"),
  },
  // <add key="DbPassword" value="..."/>
  {
    kind: "PASSWORD", probe: /<add\s/i, accept: (value, _text, _at, keep) => isSecret(value, keep),
    pattern: new RegExp(String.raw`(?<keep><add\s+(?:key|name)\s*=\s*\\?["'][^"'\n]{0,80}${SECRET_NAME}\\?["']\s+value\s*=\s*\\?["'])(?<value>[^"'\n\\]{1,200})`, "gi"),
  },
  // <Password>...</Password>, <setting name="Password" ...><value>...</value>
  {
    kind: "PASSWORD", probe: /<\/(?:value|[\w.:-]*(?:pass|pwd|secret|token|key))/i, accept: (value, _text, _at, keep) => isSecret(value, keep),
    pattern: new RegExp(String.raw`(?<keep><(?:[\w.:-]{0,60}${SECRET_NAME}(?:\s[^<>]{0,200})?|setting\s+name=\\?["'][^"'\n]{0,80}${SECRET_NAME}\\?["'][^<>]{0,100}>\s*<value)>\s*)(?<value>[^<>\n]{1,200}?)(?=\s*<\/)`, "gi"),
  },
  // DB_PASSWORD=...  password: ...  alone on a line, also behind a line number or a diff mark
  {
    kind: "PASSWORD", probe: NAME_PROBE,
    accept: (value, _text, _at, keep) => !/^[/~]|^\w+(?:\.\w+)+$/.test(value) && isSecret(value, keep) &&
      (/[A-Z]{3}[\w.-]*=$/.test(keep) || /[\d!@#^*+~?]/.test(value)),
    pattern: new RegExp(String.raw`^(?<keep>(?:\d+[:|]\s?)?[+\- ]?[ \t]*(?:export[ \t]+|set[ \t]+|\$env:)?[\w.-]{0,60}${SECRET_NAME}[ \t]*[=:][ \t]*)(?<value>[^\s"'\x60;,(){}[\]<>|&$%]{1,200})(?=[ \t]*\\?\r?$)`, "gim"),
  },
  // scheme://user:password@host
  {
    kind: "PASSWORD", probe: /:\/\/[^\s/]*@/, accept: (value) => !NOT_A_VALUE.test(value),
    pattern: new RegExp(String.raw`(?<keep>\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'<>]{1,80}:)(?<value>[^\s@/"'<>]{1,200})(?=@)`, "gi"),
  },
  // sqlcmd -P ..., --password ..., curl -u user:...
  {
    kind: "PASSWORD", probe: /\s-P|--?(?:password|passwd|pwd)\b|\bcurl\b|\bsshpass\b/i, accept: (value) => !NOT_A_VALUE.test(value),
    pattern: new RegExp(String.raw`(?<keep>\b(?:sqlcmd|osql|isql|bcp)\b[^\n|;&]{0,300}?\s-P\s*\\?["']?|\s--?(?:[Pp]assword|passwd|pwd)[ =]\\?["']?|\bsshpass\s+-p\s*\\?["']?|\bcurl\b[^\n|;&]{0,300}?\s(?:-u|--user)\s+\\?["']?[^\s:"']{1,80}:)(?<value>[^\s"'\\-][^\s"'\\]{0,200})`, "g"),
  },
  // new NetworkCredential("user", "...")
  {
    kind: "PASSWORD", probe: /Credentials?\s*\(/, accept: (value, _text, _at, keep) => isSecret(value, `password ${keep}`),
    pattern: new RegExp(String.raw`(?<keep>Credentials?\s*\(\s*[^,()\n]{1,120},\s*@?\\?")(?<value>[^"\n\\]{1,200})`, "g"),
  },
  { kind: "SECRET", probe: /Basic\s/, pattern: new RegExp(String.raw`(?<keep>\bAuthorization\\?["']?\s*[:=,]\s*\\?["']?Basic\s+)(?<value>[A-Za-z0-9+/]{8,}={0,2})`, "g") },
  { kind: "RRN", probe: /\d{6}[- ]?[1-8]\d{6}/, pattern: whole(PERSONAL_PATTERNS.RRN), accept: isResidentNumber },
  {
    kind: "BIZNO", probe: /\d{3}-\d{2}-\d{5}/, pattern: whole(PERSONAL_PATTERNS.BIZNO),
    accept: (value, text, at) => isBusinessNumber(value) || /사업자.{0,10}$/.test(text.slice(Math.max(0, at - 20), at)),
  },
  { kind: "PHONE", probe: /(?:\+82[- ]?|0)\d{1,2}[-.) ]?\s?\d{3}/, pattern: whole(PERSONAL_PATTERNS.PHONE) },
  { kind: "EMAIL", probe: /@/, pattern: whole(PERSONAL_PATTERNS.EMAIL), accept: (value) => !NOT_A_DOMAIN.test(value) },
  {
    kind: "PERSON", probe: /[자사명]\s*[:：]/,
    pattern: new RegExp(String.raw`(?<keep>(?:${PERSON_LABEL})\s*[:：]\s*)(?<value>[${SURNAME}][가-힣]{1,3})(?![가-힣])`, "g"),
  },
  // (주)이름, 주식회사 이름. Between two words the form belongs to the first, `이름(주) 납품`, unless that one is a label or ends in a particle.
  {
    kind: "COMPANY", probe: KOREAN_FORM, accept: isCompany,
    pattern: new RegExp(String.raw`(?<value>(?:(?:\([주유]\)|㈜)(?![ \t])|(?<![가-힣A-Za-z0-9])(?:\([주유]\)|㈜)[ \t]|(?<![가-힣A-Za-z0-9])(?:주식|유한)회사(?![ \t])|(?:(?<![가-힣A-Za-z0-9&][ \t]?)|(?<=(?:거래처|납품처|고객사|발주처|협력사|제조사|공급사|업체|업체명|회사명|상호|${PARTICLE})[ \t]))(?:주식|유한)회사[ \t])(?:[가-힣A-Za-z0-9&]{3,20}?(?=${PARTICLE}(?![가-힣A-Za-z0-9&]))|[가-힣A-Za-z0-9&]{2,20}))`, "g"),
  },
  // 이름(주), 이름 주식회사
  {
    kind: "COMPANY", probe: KOREAN_FORM, accept: isCompany,
    pattern: new RegExp(String.raw`(?<![가-힣A-Za-z0-9&\]])(?<value>[가-힣A-Za-z0-9&]{2,20}(?:\([주유]\)|㈜|[ \t]?(?:주식|유한)회사))(?=${PARTICLE}?(?![가-힣A-Za-z0-9]))`, "g"),
  },
  // Name Co., Ltd.  INC is a PLC instruction, so that one needs its dot.
  {
    kind: "COMPANY", probe: /\b(?:Ltd|LTD|Inc|INC|Corp|CORP|Corporation|CORPORATION|LLC|GmbH|GMBH)\b/, accept: isCompany,
    pattern: new RegExp(String.raw`(?<![\w.\\@-])(?<value>(?!(?:Copyright|COPYRIGHT|The|THE|By|BY|From|FROM|For|FOR|And|AND|Co|CO|Ltd|LTD|Inc|INC|Corp|CORP)\b|N')[A-Z][\w&'-]{1,30}(?: (?:& )?[A-Z][\w&'-]{0,30}){0,4}(?:,? (?:Co|CO)\.?,? ?(?:Ltd|LTD)\b\.?|,? (?:Ltd|LTD|Corp|CORP|Corporation|CORPORATION|LLC|GmbH|GMBH)\b\.?|,? (?:Inc|INC)\.|, Inc\b))`, "g"),
  },
];

/** Title blocks read out of a PDF have no colons: `설계 홍길동`. Too loose for code, so only document text gets it. */
const TITLE_BLOCK: Rule = {
  kind: "PERSON", probe: /설계|검토|검도|승인|작성|제도|담당|확인/,
  accept: (value) => !/^(?:변경|완료|요청|사항|일자|기준|도면|번호|조건|압력|하중|금지|유무|방법|기간|부서|전체|주의|정보|제품|공정|고정|선택|문의|이력)/.test(value),
  pattern: new RegExp(String.raw`(?<keep>(?:설계|검토|검도|승인|작성|제도|담당|확인)자?[ \t]*[:：]?[ \t]*\n?[ \t]*)(?<value>[${SURNAME}][가-힣]{1,2})(?![가-힣])`, "g"),
};

/** A bare table or column name where a statement puts one. Capitals tell SQL from `parts from Acme`. */
function inSql(text: string, at: number, end: number): boolean {
  const before = text.slice(Math.max(text.lastIndexOf("\n", at - 1) + 1, at - 500), at);
  const after = /^[^\n]{0,500}/.exec(text.slice(end, end + 500))![0];
  if (/\bSELECT\s+(?:DISTINCT\s+|TOP\s+\d+\s+)?(?:[^"';]*,\s*)?$/.test(before)) return /^(?:\s*(?:,|AS\b)[^"';]*)?\s+FROM\s/.test(after);
  // Opening its line, the keyword may stand behind a line number or a diff mark.
  return /(?:^(?:\s*\d+\s*[:|\t])?[\s"'+-]*|\b(?:SELECT|INSERT|DELETE|UPDATE|CREATE|ALTER|DROP)\s(?:[^"';]*\s)?|\b(?=UPDATE))(?:FROM|JOIN|INTO|UPDATE|TABLE|VIEW|(?:ORDER|GROUP)\s+BY)\s+$/.test(before) &&
    /^(?:\s+AS\s+\w+|\s+[A-Za-z]\w{0,2}|\s+[A-Za-z]\w*(?=\s+(?:WHERE|INNER|LEFT|RIGHT|CROSS|JOIN|ON|ORDER|GROUP|SET)\b))?\s*(?:$|[;,()"]|(?:WHERE|INNER|LEFT|RIGHT|CROSS|JOIN|ON|ORDER|GROUP|SET|WITH|VALUES|SELECT|ADD)\b)/.test(after);
}

/** A registered name that is part of an identifier, a namespace, a file name or a path is technical and stays. */
function isTechnical(text: string, at: number, end: number): boolean {
  // `\n한세` inside JSON text is a line break before the name, not a letter.
  const escaped = /\\[nrt]$/.test(text.slice(Math.max(0, at - 2), at));
  const before = escaped ? " " : text[at - 1] ?? " ", after = text[end] ?? " ";
  const latinStart = /[A-Za-z0-9]/.test(text[at]!), latinEnd = /[A-Za-z0-9]/.test(text[end - 1]!);
  if (/[A-Za-z_$@#]/.test(before) || (/\d/.test(before) && latinStart)) return true;
  if (/[가-힣]/.test(before) && !latinStart && !/(?:^|[^A-Za-z0-9_])주식회사$/.test(text.slice(Math.max(0, at - 5), at))) return true;
  if (/^[가-힣A-Za-z0-9]*[_$]/.test(text.slice(end, end + 40)) || (/[A-Za-z0-9]/.test(after) && latinEnd)) return true;
  // Two syllables are part of many words, so only a particle or a company word may follow them.
  if (!latinStart && end - at === 2 && /[가-힣]/.test(after) &&
    !/^(?:[은는이가을를의에와과로도만측향용님]|으로|이나|에서|에게|까지|부터|본사|지사|공장|직원|담당|정밀|전자|산업|기계|기술|납품)(?![가-힣]{3})/.test(text.slice(end, end + 5))) return true;
  if (after === "." && /\w/.test(text[end + 1] ?? "")) return true;
  if (before === "." && /\w/.test(text[at - 2] ?? "")) return true;
  if (latinStart && /-/.test(before) && /\w/.test(text[at - 2] ?? "")) return true;
  if (latinEnd && /-/.test(after) && /\w/.test(text[end + 1] ?? "")) return true;
  const lead = text.slice(Math.max(0, at - 40), at);
  if (latinStart && /(?:\b(?:namespace|using|imports?|package|class|module|enum|struct|interface|as|new|dim)\s+|\b(?:database|initial catalog|dbname|schema)\s*=\s*)$/i.test(lead)) return true;
  if (latinEnd && /^(?:\(|\s*=[^=])/.test(text.slice(end, end + 4))) return true;
  if (latinStart && !/['"]/.test(before) && inSql(text, at, end)) return true;
  return inPath(text, at, end);
}

function inPath(text: string, at: number, end: number): boolean {
  const lead = text.slice(Math.max(0, at - 40), at);
  const run = `${/[^\s"'<>|*?(),;[\]{}]*$/.exec(lead)![0]}${text.slice(at, end)}${/^[^\s"'<>|*?(),;[\]{}]*/.exec(text.slice(end, end + 80))![0]}`.replace(/^.*\\[nrt](?=[가-힣(㈜])/, "");
  if (/[\\/][\w .&'-]*$/.test(lead) && /^[\\/][\w.-]/.test(text.slice(end, end + 2))) return true;
  return /^(?:[A-Za-z]:|\.{0,2}|~)?[\\/]|\\|\/.*\/|^\w+:\/\//.test(run) && /[\\/]/.test(run);
}

function hide(kind: Kind, value: string): string {
  const token = placeholder(kind, value);
  // Weak passwords such as `1234` appear everywhere in code, so only distinctive ones are followed.
  if ((kind === "PASSWORD" || kind === "SECRET") && value.length >= 8 && /\d/.test(value) && /\D/.test(value)) state.credentials.set(value, token);
  return token;
}

/** Hides a name with its legal form, which shows again what it is wherever it is stored. The bare name is followed from here on. */
function hideCompany(value: string): string {
  const name = bareCompany(value);
  const token = placeholder("COMPANY", value, name);
  // Short Korean names and single Latin words mean other things too. Each name costs a search per text, so a supplier list must not add up.
  if (state.names.size < 200 && (/^[가-힣]{3,}$/.test(name) || /^[A-Z][\w&'.-]+ .*\w$/.test(name))) state.names.set(name, placeholder("COMPANY", name));
  return token;
}

function applyRule(text: string, { kind, probe, pattern, accept }: Rule): string {
  if (!probe.test(text)) return text;
  return text.replace(pattern, (match: string, ...rest) => {
    const { keep = "", value } = rest.at(-1) as { keep?: string; value: string };
    const at = (rest.at(-3) as number) + keep.length;
    const hidden = value.trimEnd();
    if (!hidden || hidden.startsWith("[[") || (accept && !accept(hidden, text, at, keep))) return match;
    return keep + (kind === "COMPANY" ? hideCompany(hidden) : hide(kind, hidden)) + match.slice(keep.length + hidden.length);
  });
}

// ── Text ─────────────────────────────────────────────────────────────────────

/** Remembers what was sent for a text, so it is scanned once and always sent the same way. */
function remember(text: string, sent: string): string {
  if (state.sent.size >= 4000) {
    state.older = state.sent;
    state.sent = new Map();
  }
  state.sent.set(text, sent);
  return sent;
}

/** The text as it may leave this PC. */
export function maskText(text: string): string {
  if (text.length < 2) return text;
  const known = state.sent.get(text);
  if (known !== undefined) return known;
  const previous = state.older.get(text);
  if (previous !== undefined) return remember(text, previous);
  let masked = text;
  for (const rule of RULES) masked = applyRule(masked, rule);
  for (const [value, token] of state.credentials) if (masked.includes(value)) masked = masked.replaceAll(value, token);
  for (const [name, token] of state.names) {
    if (masked.includes(name)) masked = masked.replaceAll(name, (_name, at: number, whole: string) => isTechnical(whole, at, at + name.length) ? name : token);
  }
  if (state.wordPattern) {
    masked = masked.replace(state.wordPattern, (word: string, at: number, whole: string) =>
      isTechnical(whole, at, at + word.length) ? word : placeholder("COMPANY", word));
  }
  return remember(text, masked);
}

/** Document text with the unlabelled names of its title block hidden; the other rules run when it is sent. */
export const maskTitleBlock = (text: string): string => applyRule(text, TITLE_BLOCK);

/** Values no rule would recognize again outside their context, so they stay hidden in stored replies. */
const CONTEXTUAL = new Set(["PASSWORD", "SECRET", "PERSON"]);

/** The text with the real values back. Placeholders this process cannot resolve stay and are listed. */
export function unmaskText(text: string, forTranscript = false): { text: string; unknown: string[] } {
  if (!text.includes("[[")) return { text, unknown: [] };
  const unknown: string[] = [];
  const real = text.replace(PLACEHOLDER, (token, kind: string) => {
    if (forTranscript && CONTEXTUAL.has(kind)) return token;
    const value = state.values.get(token);
    if (value === undefined) unknown.push(token);
    return value ?? token;
  });
  // Sent back later, this text must read as the model wrote it, less anything it named in the clear.
  if (real !== text) remember(real, maskText(text));
  return { text: real, unknown };
}

// ── Requests ─────────────────────────────────────────────────────────────────

/** Copies only what changes. */
function mapChildren<T>(value: T, change: (child: unknown, key: string) => unknown): T {
  if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
  let copy: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(value)) {
    const next = change(child, key);
    if (next !== child) (copy ??= (Array.isArray(value) ? value.slice() : { ...value }) as Record<string, unknown>)[key] = next;
  }
  return (copy ?? value) as T;
}

/** Fields that name, sign or encrypt something, and media: changing one breaks the request. */
const OPAQUE = new Set([
  "type", "role", "model", "name", "id", "call_id", "tool_use_id", "tool_call_id", "item_id", "previous_response_id", "prompt_cache_key",
  "signature", "thoughtSignature", "thought_signature", "encrypted_content", "data", "image_url", "file_data", "mimeType", "mime_type", "media_type",
  "metadata", "client_metadata", "input_schema", "inputSchema", "parameters", "format",
]);
/** Objects that carry user data under any field name. */
const ARGUMENTS = new Set(["input", "args", "arguments", "response", "json"]);
const REASONING = new Set(["thinking", "redacted_thinking", "reasoning"]);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Text that is only an encoded file: `data:` or bare base64. */
const ENCODED = /^(?:data:[\w/+.;=-]+,)?[A-Za-z0-9+/_=-]+$/;
const SECRET_FIELD = new RegExp(`${SECRET_NAME}$`, "i");

/** Every string in tool arguments, whatever its field is called; a password's field name says what it is. */
function maskAll<T>(value: T, key = ""): T {
  if (typeof value !== "string") return mapChildren(value, maskAll);
  if (SECRET_FIELD.test(key) && isSecret(value, key)) return hide("PASSWORD", value) as T;
  return (value.length > 4096 && ENCODED.test(value) ? value : maskText(value)) as T;
}

/** A provider request body as it may leave this PC. Returns the same object when nothing had to be hidden. */
export function maskPayload<T>(value: T): T {
  if (typeof value === "string") return maskAll(value);
  if (state.clean.has(value as object)) return value;
  const masked = maskFields(value);
  if (typeof masked === "object" && masked) state.clean.add(masked);
  return masked;
}

function maskFields<T>(value: T): T {
  if (typeof value === "string") return maskAll(value);
  return mapChildren(value, (child, key) => {
    if (OPAQUE.has(key) || (isRecord(child) && REASONING.has(String(child.type)))) return child;
    if (isRecord(child) && ARGUMENTS.has(key)) return maskAll(child);
    if (key !== "arguments" || typeof child !== "string") return maskFields(child);
    // Arguments replayed as JSON text: hide values, not their escaped form.
    try {
      const parsed: unknown = JSON.parse(child);
      const masked = maskAll(parsed);
      return masked === parsed ? child : JSON.stringify(masked);
    } catch {
      return maskText(child); // cut short by a stopped turn
    }
  });
}

/** Real values back in tool arguments, before the tool runs here. */
export function unmaskAll<T>(value: T): { value: T; unknown: string[] } {
  const unknown: string[] = [];
  const restore = (child: unknown): unknown => {
    if (typeof child !== "string") return mapChildren(child, restore);
    const result = unmaskText(child);
    unknown.push(...result.unknown);
    return result.text;
  };
  return { value: restore(value) as T, unknown };
}

/** The reply's text with the real values back, except those only their context gave away. */
function restoreText<T extends readonly unknown[]>(content: T): T {
  return mapChildren(content, (block) =>
    isRecord(block) && block.type === "text" ? mapChildren(block, (value, key) => key === "text" ? unmaskText(value as string, true).text : value) : block);
}

// ── Every other model call ───────────────────────────────────────────────────

// Compaction, titles, memory, side requests and helpers skip `before_provider_request`. While company mode
// is on, core's provider hooks put the same built-in adapter behind a masking `onPayload`.
const ADAPTERS = {
  "anthropic-messages": builtins.streamAnthropic,
  "openai-completions": builtins.streamOpenAICompletions,
  "openai-responses": builtins.streamOpenAIResponses,
  "openai-codex-responses": builtins.streamOpenAICodexResponses,
  "openrouter": process.env.PI_OPENROUTER_RESPONSES === "0" ? builtins.streamOpenAICompletions : builtins.streamOpenAIResponses,
  "google-generative-ai": builtins.streamGoogle,
  "google-interactions": builtins.streamGoogleInteractions,
  "ollama-chat": builtins.streamOllama,
} as Record<string, (model: unknown, context: unknown, options: unknown) => AssistantMessageEventStream>;

type StreamHook = NonNullable<ProviderHooks["stream"]>;
const streamMasked: StreamHook = (model, context, options) => {
  const onPayload: typeof options.onPayload = async (payload, ...rest) => {
    const body = await options.onPayload?.(payload, ...rest) ?? payload;
    return companyModeOn() ? maskPayload(body) : body;
  };
  const reply = ADAPTERS[model.api]!(model, context, { ...options, isOAuth: (options as { isOAuth?: boolean }).isOAuth ?? model.isOAuth, onPayload });
  // A session restores its own replies; nobody does it for these. Core rebuilds some replies from their
  // deltas, so those are restored too, holding back a placeholder until its last bracket has arrived.
  if (options.onPayload) return reply;
  const restored = new AssistantMessageEventStream();
  void (async () => {
    let held = "";
    try {
      for await (const event of reply) {
        if (event.type === "text_delta") {
          const text = held + event.delta;
          const open = /\[(?:\[[A-Z2-7-]{0,24}\]?)?$/.exec(text)?.index ?? text.length;
          held = text.slice(open);
          event.delta = unmaskText(text.slice(0, open), true).text;
          if (!event.delta) continue;
        } else if (event.type === "text_end") {
          if (held) restored.push({ ...event, type: "text_delta", delta: held });
          held = "";
          event.content = unmaskText(event.content, true).text;
        } else if (event.type === "done") event.message.content = restoreText(event.message.content);
        restored.push(event);
      }
      restored.end();
    } catch (error) {
      restored.fail(error);
    }
  })();
  return restored;
};

/** Puts masking in front of these providers while company mode is on, and core's own adapters back when it is off. */
export function coverProviders(registry: { getAll(): readonly { provider: string; api: string }[] }): void {
  if (!companyModeOn()) {
    for (const [provider, stream] of state.hooks) if (getProviderHooks(provider)?.stream === stream) setProviderHooks(provider, undefined);
    state.hooks.clear();
    return;
  }
  for (const [provider, models] of Map.groupBy(registry.getAll(), (model) => model.provider)) {
    // Core sends these through their own code, not by `api`.
    if (provider === "gitlab-duo" || getProviderHooks(provider) || models.some(({ api }) => !Object.hasOwn(ADAPTERS, api))) continue;
    setProviderHooks(provider, { stream: streamMasked });
    state.hooks.set(provider, streamMasked);
  }
}

// ── Images ───────────────────────────────────────────────────────────────────

export interface MaskedImage {
  data: string;
  mimeType: string;
  masked: number;
  /** Something may still be visible, or the image could not be read at all (`failed`). */
  review: boolean;
  failed?: boolean;
}

const digestOf = (data: string) => createHash("sha256").update(data).digest("hex");
const IMAGE_TIMEOUT_MS = 90_000;

export const imageCleared = (data: string): boolean => state.images.has(digestOf(data));
export const clearImage = (data: string): void => { state.images.add(digestOf(data)); };

function runMasker(python: string, script: string, request: string, signal?: AbortSignal): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(python, ["-B", script], { stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.any([AbortSignal.timeout(IMAGE_TIMEOUT_MS), ...(signal ? [signal] : [])]) });
  const out: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.on("error", reject);
  child.on("close", (code) => { if (code === 0) resolve(Buffer.concat(out).toString("utf8")); else reject(new Error(`company_mask.py exited with ${code}`)); });
  child.stdin.on("error", () => undefined);
  child.stdin.end(request);
  return promise;
}

/** The copy of an image that may leave this PC, painted over by the local OCR script. Never throws: a failed image asks for review. */
export async function maskImage(image: { data: string; mimeType: string }, signal?: AbortSignal): Promise<MaskedImage> {
  const agentDir = getAgentDir();
  const script = [join(agentDir, "extensions/lib/company_mask.py"), join(process.cwd(), "Tools/OMP_Global_Config/agent/extensions/lib/company_mask.py")].find(existsSync);
  const omp = join(homedir(), ".omp");
  const python = join(omp, "python-env/bin/python");
  try {
    if (!script || !existsSync(python)) throw new Error("local OCR is not installed");
    const reply = JSON.parse(await runMasker(python, script, JSON.stringify({
      image: image.data, words: state.words, patterns: PERSONAL_PATTERNS, modelsDir: join(omp, "ocr-models"),
    }), signal)) as { image: string; mimeType: string; masked: unknown[]; review: boolean };
    return { data: reply.image, mimeType: reply.mimeType, masked: reply.masked.length, review: reply.review };
  } catch (error) {
    console.warn("[company mode] image not masked:", error instanceof Error ? error.message : error);
    return { ...image, masked: 0, review: true, failed: true };
  }
}

// ── Sessions ─────────────────────────────────────────────────────────────────

/** These arguments leave this PC, or another handler rewrites them, so placeholders stay. */
const staysHidden = (tool: string, input: Record<string, unknown>) =>
  tool === "task" || tool === "web_search" || tool === "generate_image" ||
  (tool === "read" && typeof input.path === "string" && /^https?:/i.test(input.path));

/** The extension: hide in every provider request, restore in replies and in the arguments of local tools. */
export function companyMode(pi: ExtensionAPI): void {
  const covers = (_event: unknown, ctx: ExtensionContext) => { coverProviders(ctx.modelRegistry); };
  pi.on("session_start", covers);
  pi.on("input", covers);
  pi.on("before_provider_request", ({ payload }) => companyModeOn() ? maskPayload(payload) : undefined);

  // Restoring also runs while the mode is off: the conversation can still hold placeholders.
  pi.on("assistant_message", ({ message }) => {
    const content = restoreText(message.content);
    return content === message.content ? undefined : { content };
  });

  pi.on("tool_call", (event) => {
    // Where the mode was never on, no placeholder can be ours.
    if (!companyModeOn() && !state.salt) return undefined;
    const input = event.input as Record<string, unknown>;
    const { value, unknown } = unmaskAll(input);
    if (unknown.length > 0) {
      return { block: true, reason: `Company mode cannot restore ${[...new Set(unknown)].join(", ")}. Read the source of that value again, then retry with the placeholder shown there.` };
    }
    if (value === input || staysHidden(event.toolName, input)) return undefined;
    // A hashline edit derives its paths from `input`; the host derives them again.
    if (event.toolName === "edit" && typeof value.input === "string") {
      const { path: _path, paths: _paths, ...rest } = value;
      return { input: rest };
    }
    return { input: value };
  });

  pi.on("tool_result", async (event) => {
    if (event.toolName !== "read" || !companyModeOn()) return undefined;
    const pdf = /\.pdf(?:$|[:?])/i.test(String((event.input as { path?: unknown }).path ?? ""));
    if (!pdf && !event.content.some((block) => block.type === "image")) return undefined;
    const content: typeof event.content = [];
    for (const block of event.content) {
      if (block.type === "text" && pdf) content.push({ ...block, text: maskTitleBlock(block.text) });
      else if (block.type !== "image" || imageCleared(block.data)) content.push(block);
      else {
        const image = await maskImage(block);
        if (image.failed) {
          content.push({ type: "text", text: "[Company mode: this image could not be checked on this PC, so it was not sent.]" });
          continue;
        }
        clearImage(image.data);
        content.push({ ...block, data: image.data, mimeType: image.mimeType });
        if (image.review) content.push({ type: "text", text: "[Company mode: part of this image could not be read clearly; tell the user to check it for company details.]" });
      }
    }
    return { content };
  });
}
