import { expandMenuPrices } from "./interpreter-voice/meaning";
import { priceMismatch } from "./interpreter-voice/prices";

/**
 * 통역 자막에서 숫자와 거기 붙은 단위(`125,000동`, `010-0000-0000`, `5만 동`, `50 nghìn đồng`)를 찾아
 * 눈에 띄게 그릴 조각으로 나눈다. 받아쓰기가 숫자를 틀리게 들었을 때 사용자가 바로 확인하게 하는
 * 표시일 뿐이며 값을 고치거나 해석하지 않는다.
 */
const NUM = String.raw`\d(?:[\d,.:/-]*\d)?`;
const MULT = String.raw`(?:[kK](?![A-Za-z])|%|만|억|천|백)`;
const UNIT = String.raw`(?:원|동|위안|달러|엔|바트|đồng|nghìn|ngàn|triệu|tỷ|VND|[$€£¥₩₫]|개|명|시|분|번|층|년|월|일|(?:kg|km|cm|ml|g|m)(?![A-Za-z]))`;
/** `$125.00`·`€50`처럼 숫자 앞에 붙는 통화 기호(뒤에 붙는 기호는 UNIT이 받는다). */
const PREFIX = String.raw`[$€£¥₩₫]?`;
/** `12만 5천 동`처럼 배수 단위로 이어지는 금액은 한 덩어리로 묶는다. */
const NUMBER_RUN = new RegExp(`${PREFIX}${NUM}(?:\\s?${MULT})*(?:\\s?${NUM}(?:\\s?${MULT})+)*(?:\\s?${UNIT}){0,2}`, "gu");

export interface NumberSpan {
  text: string;
  number: boolean;
}

export function splitNumberSpans(text: string): NumberSpan[] {
  const spans: NumberSpan[] = [];
  let last = 0;
  for (const match of text.matchAll(NUMBER_RUN)) {
    const start = match.index ?? 0;
    if (start > last) spans.push({ text: text.slice(last, start), number: false });
    spans.push({ text: match[0], number: true });
    last = start + match[0].length;
  }
  if (last < text.length) spans.push({ text: text.slice(last), number: false });
  return spans;
}

// Keep comparison stricter than highlighting. Scale to hundredths of a base
// unit (cm, g, seconds) before comparing, never to a guessed exchange rate.
const units: [string, number, string][] = [
  ["JPY", 1, "円 엔 jpy yen yên"], ["KRW", 1, "₩ 원 ウォン krw won"],
  ["USD", 1, "달러 ドル usd dollar dollars"], ["EUR", 1, "€ 유로 ユーロ eur euro euros"],
  ["VND", 1, "₫ 동 ドン đồng vnd"], ["CNY", 1, "위안 元 cny yuan"],
  ["$", 1, "$"], ["¥", 1, "¥"],
  ["quantity", 1, "개 つ 個 piece pieces"], ["people", 1, "명 人 people"],
  ["distance", 100000, "km 킬로미터 キロメートル kilometer kilometers kilometre kilometres"],
  ["distance", 100, "m 미터 メートル meter meters metre metres mét"],
  ["distance", 1, "cm 센티미터 センチメートル centimeter centimeters centimetre centimetres"],
  ["mass", 1000, "kg 킬로그램 キログラム kilogram kilograms"],
  ["mass", 1, "g 그램 グラム gram grams gam"],
  ["duration", 3600, "시간 時間 hour hours hr hrs giờ"],
  ["duration", 60, "분 分 分間 minute minutes min mins phút"],
  ["duration", 1, "초 秒 second seconds sec secs giây"],
  ["percent", 1, "% 퍼센트 パーセント percent"],
];
const aliases = new Map<string, { kind: string; scale: number }>();
for (const [kind, scale, names] of units) {
  for (const name of names.split(" ")) aliases.set(name, { kind, scale });
}
const names = [...aliases.keys()].sort((a, b) => b.length - a.length).join("|").replace("$", "\\$");
const suffix = new RegExp(`^\\s*(${names})`, "u");
const number = /(?:([$€¥₩₫]|(?<!\p{L})(?:jpy|krw|usd|eur|vnd|cny))\s*)?([+-]?\d+(?:[.,]\d+)*)/gu;
const englishCount = String.raw`\b(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\s+`;
// A single attached Sino-Korean syllable can be ordinary prose (이동, 회사원).
const koreanCount = String.raw`(?<!\p{L})(?:(?:한|두|세|네|다섯|여섯|일곱|여덟|아홉|열)\s*|[일이삼사오육칠팔구십백천만]+\s+|[일이삼사오육칠팔구십백천만]+(?=시간|분|초|킬로|미터|그램)|[일이삼사오육칠팔구십백천만]*[십백천만][일이삼사오육칠팔구]*)`;
const particle = /^(?:입니다|이에요|예요|이요|요|이야|이고|이고요|인가요|은|는|이|가|을|를|에|에서|부터|까지|만|과|와|씩|간|이나|나|로|으로|도|정도|후|전|짜리)(?!\p{L})|^\p{Script=Hiragana}/u;
const written = new RegExp(`(?:${englishCount}|${koreanCount}|[一二三四五六七八九十百千万]\\s*)(${names})(?!\\p{Script=Latin})`, "gu");
const unitBoundary = (tail: string) => !/^\p{L}/u.test(tail) || particle.test(tail);

function numericFacts(input: string) {
  const normalized = input.normalize("NFKC");
  if (/\d\s*[GM](?!\p{Script=Latin})/u.test(normalized)) return;
  const text = normalized.toLowerCase();
  if (/\d[^,.\d]*(?:[-/〜~–—]|\bto\b|부터|에서|から|đến)\s*\d|\d\s*:\s*\d|半|시간\s*반|\bhalf\b/u.test(text)) return;
  let writtenDuration = false;
  for (const match of text.matchAll(written)) {
    const tail = text.slice((match.index ?? 0) + match[0].length);
    // A connective can join written hours to numeric minutes, unlike 시간대 or 시간표.
    if (!unitBoundary(tail) && !/^(?:하고|이랑|랑|에다|에다가|쯤)\s*\d/u.test(tail)) continue;
    if (aliases.get(match[1])?.kind !== "duration") return;
    writtenDuration = true;
  }
  const numericOnly = /^[\s\d.,+-]+$/.test(text);
  let adjacent: { kind: string; scale: number } | undefined;
  const parts = new Map<string, number[]>();
  const joined = new Set<string>();
  let connector = false;
  const decimalComma = new Map<string, Map<number, number>>();
  const facts = new Map<string, number[]>();
  for (const match of text.matchAll(number)) {
    const [, prefix, token] = match;
    if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(token)) return;
    const [whole, fraction = ""] = token.replaceAll(",", "").split(".");
    const value = Number(whole + fraction.padEnd(2, "0"));
    const start = match.index ?? 0;
    const before = text[start - 1] ?? "";
    const after = text.slice(start + match[0].length);
    const end = suffix.exec(after);
    const unit = numericOnly ? { kind: "digits", scale: 1 } : aliases.get(prefix || end?.[1] || "");
    // Unknown or conflicting units invalidate the whole comparison, not just one fact.
    if (!unit || (prefix && end) || /[.\p{Script=Latin}]/u.test(before)) return;
    const tail = after.slice(end?.[0].length);
    if (/^\d|^\s*(?:[/:%]|per\b)/u.test(tail)) return;
    if (prefix && /^\s*\p{L}/u.test(tail)) return;
    // Allow attached particles, but not word prefixes such as 개월, 분기, miles or minimum.
    // Standalone Vietnamese giờ may denote a clock time, not elapsed hours.
    if (end?.[1] === "giờ" && !/^\s+và\s+\d+\s*phút(?!\p{L})/u.test(tail)) return;
    if (!unitBoundary(tail) && !/^(?:하고|이랑|랑)\s*\d/u.test(tail)) return;
    const scaled = value * unit.scale;
    if (!Number.isSafeInteger(scaled)) return;
    const measure = ["distance", "duration", "mass"].includes(unit.kind);
    const ambiguous = (measure || unit.kind === "percent") && /^[+-]?\d+,\d{3}$/.test(token);
    if (ambiguous) {
      if (!decimalComma.has(unit.kind)) decimalComma.set(unit.kind, new Map());
      const counts = decimalComma.get(unit.kind)!;
      counts.set(scaled, (counts.get(scaled) ?? 0) + 1);
    }
    // Only adjacent descending units form one quantity (1 hour 30 minutes).
    const combine = !ambiguous && adjacent?.kind === unit.kind && adjacent.scale > unit.scale;
    if (combine && connector) joined.add(unit.kind);
    connector = /^\s*(?:,|and|và|하고|이랑|랑|과|와|と|、)\s*\d/iu.test(tail);
    adjacent = measure && !ambiguous && (connector || /^\s*\d/.test(tail)) ? unit : undefined;
    if (!facts.has(unit.kind)) facts.set(unit.kind, []);
    const values = facts.get(unit.kind)!;
    // Preserve list elements when only one side groups units (1 kg and 500 g vs 1000 g and 500 g).
    if (combine && !parts.has(unit.kind)) parts.set(unit.kind, values.slice());
    parts.get(unit.kind)?.push(scaled);
    if (combine) {
      const total = values[values.length - 1] + scaled;
      if (!Number.isSafeInteger(total)) return;
      values[values.length - 1] = total;
    } else values.push(scaled);
  }
  return { facts, decimalComma, writtenDuration, parts, joined };
}

// A comma can only shrink a value by 1000. From largest magnitude down,
// each surplus must move to its smaller value, using only actual comma tokens.
function canMatch(a: number[], b: number[], ac?: Map<number, number>, bc?: Map<number, number>) {
  const balance = new Map<number, number>();
  for (const value of a) balance.set(value, (balance.get(value) ?? 0) + 1);
  for (const value of b) balance.set(value, (balance.get(value) ?? 0) - 1);
  for (const value of [...balance.keys()].sort((x, y) => Math.abs(y) - Math.abs(x))) {
    const surplus = balance.get(value)!;
    if (!surplus) continue;
    const available = (surplus > 0 ? ac : bc)?.get(value) ?? 0;
    const smaller = value / 1000;
    if (!value || Math.abs(surplus) > available || !balance.has(smaller)) return false;
    balance.set(smaller, balance.get(smaller)! + surplus);
  }
  return true;
}

// Compare a symbol's amount to a compatible explicit denomination, never to
// infer a swap. With multiple currencies the symbol cannot be assigned safely.
function matchSymbol(symbols: Map<string, number[]>, explicit: Map<string, number[]>) {
  const symbol = symbols.has("$") ? "$" : symbols.has("¥") ? "¥" : undefined;
  if (!symbol) return;
  const code = symbol === "$" ? "USD" : "JPY";
  const amounts = symbols.get(symbol)!;
  if (explicit.get(code)?.length !== amounts.length) return;
  for (const kind of [...symbols.keys(), ...explicit.keys()]) {
    if (kind !== symbol && kind !== code && /^(?:[A-Z]{3}|[$¥])$/.test(kind)) return;
  }
  if (symbols.has(code) || explicit.has(symbol)) return;
  symbols.delete(symbol);
  symbols.set(code, amounts);
}

/** Compare complete multisets: reordering is harmless; missing facts may be spoken as words. */
export function hasNumericMismatch(original: string, translation: string): boolean {
  original = expandMenuPrices(original);
  translation = expandMenuPrices(translation);
  if (priceMismatch(original, translation)) return true;
  const left = numericFacts(original);
  const right = numericFacts(translation);
  if (!left || !right) return false;
  matchSymbol(left.facts, right.facts);
  matchSymbol(right.facts, left.facts);
  let mismatch = false;
  const currencies: number[][] = [[], []];
  for (const kind of new Set([...left.facts.keys(), ...right.facts.keys()])) {
    // A spoken hour can hide part of a duration, not an independent price.
    if (kind === "duration" && (left.writtenDuration || right.writtenDuration)) continue;
    let a = left.facts.get(kind) ?? [];
    let b = right.facts.get(kind) ?? [];
    const listA = left.parts.get(kind) ?? a;
    const listB = right.parts.get(kind) ?? b;
    if (listA.length === listB.length && (a.length !== b.length || /respectively|각각|それぞれ|lần lượt/iu.test(`${original} ${translation}`))) {
      a = listA;
      b = listB;
    } else if (kind !== "duration" && ((left.joined.has(kind) && !right.parts.has(kind)) ||
      (right.joined.has(kind) && !left.parts.has(kind)))) continue;
    if (a.length !== b.length) {
      // An explicit currency substitution is reliable only at the same face value.
      if (!/^[A-Z]{3}$/.test(kind)) return false;
      currencies[0].push(...a);
      currencies[1].push(...b);
    } else if (a.sort().join() !== b.sort().join()) {
      // A comma can be decimal.
      const ac = left.decimalComma.get(kind);
      const bc = right.decimalComma.get(kind);
      if ((ac || bc) && canMatch(a, b, ac, bc)) continue;
      mismatch = true;
    }
  }
  if (currencies[0].sort().join() !== currencies[1].sort().join()) return false;
  return mismatch || currencies[0].length > 0;
}
