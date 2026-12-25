const currencies = new Map<string, string>();
for (const names of [
  "krw 원 won ₩ ウォン", "vnd 동 đồng ₫ đ ドン", "usd 달러", "eur 유로 euro euros €",
  "jpy 엔 yen yên 円", "cny 위안 yuan 元",
]) {
  const [code, ...aliases] = names.split(" ");
  currencies.set(code, code);
  for (const alias of aliases) currencies.set(alias, code);
}
currencies.set("đô la mỹ", "usd");

const digits = new Map<string, number>();
for (const words of ["영일이삼사오육칠팔구".split(""), "không một hai ba bốn năm sáu bảy tám chín".split(" ")]) {
  words.forEach((word, i) => digits.set(word, i));
}
digits.set("mốt", 1);
digits.set("tư", 4);
digits.set("lăm", 5);
const scales: Record<string, number> = {
  십: 10, 백: 100, 천: 1000, 만: 10000, 억: 100000000,
  mười: 10, mươi: 10, trăm: 100, nghìn: 1000, ngàn: 1000, triệu: 1000000,
};

// A large unit multiplies the whole preceding section: 백이십만 = (100+20)*10000.
function value(raw: string) {
  if (/^\d{1,3}(?: \d{3})+$/u.test(raw)) raw = raw.replace(/ /g, "");
  let total = 0, section = 0, pending: number | undefined;
  let lastLarge = Infinity, lastSmall = Infinity;
  let counted = false; // An omitted multiplier (만 원) is one; a stated zero stays zero.
  let half = 0; // What a following "rưỡi" is worth: triệu rưỡi = 1,500,000.
  const tokens = raw.match(/\d+(?:[.,]\d+)*|[가-힣]|\p{Script=Latin}+/gu) ?? [];
  for (const [index, token] of tokens.entries()) {
    if (token === "lẻ" || token === "linh") continue;
    if (token === "rưỡi" || token === "rưởi") {
      if (pending !== undefined || !half) return;
      if (half >= 500) total += half;
      else section += half;
      half = 0;
      continue;
    }
    const scale = scales[token];
    half = /^(?:trăm|nghìn|ngàn|triệu)$/u.test(token) ? scale / 2 : 0;
    if (!scale) {
      if (pending !== undefined) return;
      if (digits.has(token)) pending = digits.get(token);
      else if (/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?:\.\d{3})+)$/u.test(token)) pending = Number(token.replace(/[.,]/g, ""));
      // "1,5 triệu" is one and a half million; three digits after the mark is grouping.
      else if (tokens[index + 1] === "triệu" && /^\d+[.,]\d{1,2}$/u.test(token)) pending = Number(token.replace(",", "."));
      else return;
      continue;
    }
    if (scale >= 10000 || token === "nghìn" || token === "ngàn") {
      if (scale >= lastLarge) return;
      total += Math.round((pending === undefined && !counted ? 1 : section + (pending ?? 0)) * scale);
      lastLarge = scale;
      lastSmall = Infinity;
      section = 0;
      counted = false;
    } else {
      if (scale >= lastSmall) return;
      section += (pending ?? 1) * scale;
      lastSmall = scale;
      counted = true;
    }
    pending = undefined;
  }
  const amount = total + section + (pending ?? 0);
  if (Number.isSafeInteger(amount)) return amount;
}

const word = String.raw`(?:[\d영일이삼사오육칠팔구십백천만억]+(?:[.,]\d+)*|(?:không|một|mốt|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười|mươi|trăm|nghìn|ngàn|triệu|rưỡi|rưởi|lẻ|linh)(?!\p{L}))`;
const units = [...currencies.keys()].sort((a, b) => b.length - a.length).join("|");
const price = new RegExp(String.raw`(?<![\p{L}\d])(?:(krw|vnd|usd|eur|jpy|cny|₩|₫|€) *)?(${word}(?: ${word}){0,19}) *((?:${units})(?!\p{Script=Latin}))?`, "gu");
const particle = /^(?:입|이|인|일|은|는|을|를|에|으|짜리|씩|만|과|와|도|정도|요|밖에|보다|부터|까지)/u;

const bundle = /(?<![\p{L}\d])(\d{1,3}|한|두|세|네|하나|둘|셋|넷|một|hai|ba|bốn) *(?:개|잔|그릇|cái|ly|cốc|tô|phần)?(?:에|은|는|이면| là| giá)?[: ]*$/u;
const nativeCounts = new Map([["한", 1], ["하나", 1], ["두", 2], ["둘", 2], ["세", 3], ["셋", 3], ["네", 4], ["넷", 4]]);

function amounts(input: string) {
  const text = input.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ")
    .replace(/(\d)k(?= *(?:đồng|đ|vnd|₫)(?!\p{L}))/gu, "$1 nghìn")
    .replace(/(\d)(?=nghìn|ngàn|triệu)/gu, "$1 ")
    .replace(/([가-힣])(?=\d)/gu, "$1 ");
  if (/[\d만천백십] *(?:원|동|won|đồng|nghìn|ngàn)? *(?:[~〜–—-]|부터|to\b|đến\b) *[\d일이삼사오육칠팔구십백천만]/u.test(text)) return;
  const moneyContext = /가격|요금|금액|베트남|깎|할인|결제|지불|판매|구매|싸다|비싸|거스름|지폐|환전|얼마/u.test(text);
  const prices: string[] = [], totals: string[] = [], bare: number[] = [];
  const items: string[] = [], tiers: string[] = [];
  for (const match of text.matchAll(price)) {
    const [full, prefix, raw, suffix] = match;
    if (match.index >= 2 && /\d[.,:]/u.test(text.slice(match.index - 2, match.index))) continue;
    const tail = text.slice(match.index + full.length);
    if (suffix && /^[가-힣]/u.test(tail) && !particle.test(tail)) continue;
    if (!prefix && /^[영일이삼사오육칠팔구]$/u.test(raw) && !full.includes(" ")) continue;
    if (suffix === "đồng" && /^ (?:nghiệp|xuân|hồ|ý|minh|đội)(?!\p{L})/u.test(tail)) continue;
    if (suffix === "동" && /^\d{1,4}$/u.test(raw)) {
      if (/^(?:에|으로|에서)? *(?:입구|현관|아파트|건물|도착|가 |내려|\d+ *(?:호|층))/u.test(tail)) continue;
      if (!moneyContext && !/^에 팔/u.test(tail) && (!full.includes(" ") || /^에/u.test(tail))) continue;
    }
    const amount = value(raw);
    if (prefix || suffix) {
      if (amount === undefined || (prefix && suffix && currencies.get(prefix) !== currencies.get(suffix))) return;
      const key = `${currencies.get(prefix || suffix)}:${amount}`;
      prices.push(key);
      const before = text.slice(Math.max(0, match.index - 40), match.index);
      if (/(?:총(?:금액|액|합)?|합계|다 합쳐서?|모두|tổng(?: cộng| số tiền| tiền)?|tất cả|cộng lại|hết)(?:은|는|이|가| là)?[: ]*$/u.test(before) ||
          /^ (?:tổng cộng|tất cả)(?!\p{L})/u.test(tail)) {
        totals.push(key);
      } else {
        items.push(key);
        const size = bundle.exec(before)?.[1];
        if (size) tiers.push(`${nativeCounts.get(size) ?? digits.get(size) ?? Number(size)}:${key}`);
      }
    } else if (amount !== undefined) bare.push(amount);
  }
  return { prices: prices.sort(), totals: totals.sort(), tiers: tiers.sort(), items, bare };
}

// A separately stated total belongs to the bill, not to whichever dish came last.
export function itemPrices(clause: string, count: number) {
  const items = amounts(clause)?.items;
  if (items?.length === 1) return Array<string>(count).fill(items[0]);
  if (items?.length === count && /각각|순서대로|lần lượt|theo thứ tự/iu.test(clause)) return items;
}

export function voicePriceCheck(original: string, source: string, target: string) {
  if (![source, target].every(language => language === "ko" || language === "vi")) return;
  const expected = amounts(original);
  if (!expected?.prices.length) return;
  return (text: string) => {
    const actual = amounts(text);
    if (!actual || actual.prices.length !== expected.prices.length ||
        actual.prices.some((p, i) => p !== expected.prices[i])) return true;
    // A unit price and a total can be transposed without changing the multiset.
    if (expected.prices.length > 1 && expected.totals.length &&
        (actual.totals.length !== expected.totals.length || actual.totals.some((p, i) => p !== expected.totals[i]))) return true;
    return expected.tiers.length > 1 && expected.tiers.length === actual.tiers.length &&
      expected.tiers.some((p, i) => p !== actual.tiers[i]);
  };
}

// The UI also sees unrelated languages, incomplete captions and ambiguous symbols.
export function priceMismatch(original: string, translated: string) {
  const a = amounts(original)?.prices;
  if (!a?.length || !a.every(p => /^(krw|vnd):/u.test(p))) return false;
  const b = amounts(translated);
  if (!b) return false;
  if (a.length === b.prices.length && b.prices.every(p => /^(krw|vnd):/u.test(p))) {
    return a.some((p, i) => p !== b.prices[i]);
  }
  return a.length === 1 && !b.prices.length && a[0].startsWith("krw:") && /원|₩/u.test(original) &&
    b.bare.includes(Number(a[0].slice(4))) && /nghìn|ngàn|giá|tiền|bớt|giảm|^\s*[\d.,]+\s*$/iu.test(translated) &&
    !/won|krw|vnd|đồng|₩|₫|ウォン|원|円|yen|dollar|달러|유로|[$€¥]/iu.test(translated);
}
