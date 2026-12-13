import { meaningCheck } from "../interpreter-voice/meaning";
import { voicePriceCheck } from "../interpreter-voice/prices";
import { hasNumericMismatch } from "../translator-numbers";

// The order checker binds quantities to known dishes. These counters also occur
// alone or with arbitrary nouns (water, tickets, people, ...).
const counts = new Map<string, number>();
for (const series of [
  // Standalone Sino-Korean syllables can be determiners or part of a noun (이 병, 사장).
  "한 두 세 네 다섯 여섯 일곱 여덟 아홉 열", "하나 둘 셋 넷",
  "一 二 三 四 五 六 七 八 九 十", "ひと ふた みっ よっ いつ むっ なな やっ ここの とお",
  "một hai ba bốn năm sáu bảy tám chín mười", "one two three four five six seven eight nine ten",
]) {
  series.split(" ").forEach((word, i) => counts.set(word, i + 1));
}
// Do not read the trailing “hai” of “mười hai cái” as two.
for (const [word, value] of [...counts]) {
  if (/^(?:một|hai|ba|bốn|sáu|bảy|tám|chín)$/.test(word)) counts.set(`mười ${word}`, 10 + value);
}
counts.set("mười lăm", 15);
// Unlike 병 or 장, 인분 normally takes Sino-Korean numerals. An attached 대
// after a word can instead be part of 세대 (generation) or 열대 (tropics).
const servings = "일이삼사오육칠팔구십";
const koCounter = String.raw`(?:개|잔|그릇|접시|인분|병|명|장|권|(?<=[\s\d])대|봉지)(?=$|[^가-힣]|주세요|입니다|이에요|이요|예요|이야|만|씩|에|은|는|을|를|과|와|도|의|으로)`;
const latinCounter = String.raw`(?:cái|chiếc|ly|cốc|phần|suất|tô|bát|đĩa|chai|người|vé|củ|pieces?|cups?|glass(?:es)?|bowls?|bottles?|people|persons?|servings?)(?!\p{L})`;
const countWord = String.raw`(?<![가-힣一二三四五六七八九十百千\p{Script=Latin}])(?<!mươi )(?<!trăm )(?<!twenty )(?:${[...counts.keys()].join("|")})`;
const count = new RegExp(String.raw`(?<![\d.,])(\d+|${countWord}|(?<![가-힣])[${servings}](?=\s*인분))\s*(?:${koCounter}|個|つ|杯|人前|人|皿|本|枚|台|${latinCounter})`, "giu");
const spokenCount = new RegExp(String.raw`(?<![\p{L}\d.,])(${countWord}|\d+)(?![\p{L}\d]|[.,]\d)`, "giu");

function quantities(text: string) {
  const values: number[] = [];
  for (const match of text.matchAll(count)) {
    const token = match[1].toLowerCase();
    values.push(counts.get(token) ?? (/^\d/.test(token) ? Number(token) : servings.indexOf(token) + 1));
  }
  return values;
}

function missingCount(text: string, language: string) {
  if (!["ko", "vi", "ja", "en"].includes(language)) return false;
  return !/[\p{N}一二三四五六七八九十]|[둘셋넷]|두\s*분|both|pair|couple|dozen|eleven|twelve|teen\b|ty\b|hundred/iu.test(text) &&
    !text.match(spokenCount);
}

const currency = /[$€¥₩₫]\s*\d|(?:krw|vnd|usd|eur|jpy|cny)\s*\d|\d\s*(?:원|엔|달러|유로|위안|円|ウォン|ドル|ドン|元|[$€¥₩₫]|(?:won|yen|dollars?|euros?|đồng|krw|vnd|usd|eur|jpy|cny)(?!\p{L}))/iu;
const measures = [
  /\d\s*(?:kg|g|kilograms?|grams?|그램|킬로그램|グラム|キログラム)(?!\p{Script=Latin})/u,
  /\d\s*(?:cm|km|m|(?:kilo|centi)?met(?:er|re)s?|미터|킬로미터|센티미터|メートル)(?!\p{Script=Latin})/u,
  /\d\s*(?:시간|분(?!기)|초|時間|分|秒|hours?|minutes?|seconds?|phút|giây)(?!\p{Script=Latin})/u,
  /\d\s*(?:%|퍼센트|パーセント|percent\b)/u,
];

function bareNumber(text: string) {
  const token = text.trim().replace(/[.!?。]$/, "");
  if (/^[+-]?\d{1,3}(?:[., ]\d{3})+$/.test(token)) return token.replace(/[., ]/g, "");
  if (/^[+-]?\d+(?:[.,]\d{1,2})?$/.test(token)) return token.replace(",", ".");
}

// Live Translate may finish its price first. Do not accept that as proof that
// the original said the same thing, or translate a partial original on its own.
export function unconfirmedFastDetail(original: string, output: string, source: string, target: string) {
  if (!original.trim()) return true;
  if (voicePriceCheck(output, target, source) && !voicePriceCheck(original, source, target)) return true;
  return quantities(output.normalize("NFKC")).some(value => value > 1) && missingCount(original, source) &&
    !quantities(original).length;
}

/** Undefined lets ordinary speech stream. A true result rejects a completed translation. */
export function fastTranslationCheck(original: string, source: string, target: string): ((output: string) => boolean) | undefined {
  const meaning = meaningCheck(original, source, target);
  original = original.normalize("NFKC").replace(/\s+/gu, " ");
  const expected = quantities(original);
  const number = bareNumber(original);
  const measure = measures.find(pattern => pattern.test(original));
  if (!meaning && !expected.length && !number && !measure && !currency.test(original)) return;

  return output => {
    if (meaning?.(output)) return true;
    output = output.normalize("NFKC").replace(/\s+/gu, " ");
    const actualNumber = bareNumber(output);
    if (number && actualNumber) return hasNumericMismatch(number, actualNumber);
    const actual = quantities(output);
    if (number && actual.length === 1) return Number(number) !== actual[0];
    if (expected.length === 1 && actualNumber) return expected[0] !== Number(actualNumber);
    // A single serving may be implicit. Account for repeated quantities, but
    // do not count a bare number or a shared "two each" as an omission.
    if (expected.length > actual.length && missingCount(output.replace(count, " "), target) &&
      !/각각|씩|ずつ|\beach\b|mỗi/iu.test(output)) {
      const left = new Map<number, number>();
      for (const value of actual) left.set(value, (left.get(value) ?? 0) + 1);
      for (const value of expected) {
        if (value <= 1) continue;
        const remaining = left.get(value);
        if (!remaining) return true;
        left.set(value, remaining - 1);
      }
    }
    if (expected.length === 1 && !actual.length && !meaning && !measure && target === "en" &&
      !currency.test(output) && !measures.some(pattern => pattern.test(output))) {
      const words = [...output.matchAll(spokenCount)];
      if (words.length === 1) {
        const token = words[0][1].toLowerCase();
        return expected[0] !== (counts.get(token) ?? Number(token));
      }
    }
    if (expected.length && expected.length === actual.length && expected.slice().sort().join() !== actual.sort().join()) return true;
    if (measure && !measure.test(output) && (actual.length || measures.some(pattern => pattern.test(output)))) return true;
    if (expected.length && !actual.length && !measure && measures.some(pattern => pattern.test(output))) return true;
    return hasNumericMismatch(original, output);
  };
}
