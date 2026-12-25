import { ingredientCheck } from "./ingredients";
import { itemPrices, voicePriceCheck } from "./prices";

// Keep item attributes together even if the translator changes the order of the clauses.
const stew = /김치\s*찌개|キムチ\s*チゲ|kim\s*chi[\s-]*(?:jjigae|chigae|stew|soup)|(?:canh|lẩu)\s+kim\s*chi/iu;
const menu = [
  stew,
  /라면|라멘|ラーメン|らーめん|(?<!\p{L})(?:mì\s+)?(?:ramens?|ramyeon|ramyun|instant noodles?|mì gói|mì ăn liền|mì Hàn Quốc)(?!\p{L})/iu,
  /커피|コーヒー|(?<!\p{L})(?:coffees?|cà\s*phê)(?!\p{L})/iu,
  /(?<![가-힣])(?:녹차|홍차|차)(?=$|[\s은는를도에,.!?]|\d)|お?茶|紅茶|緑茶|(?<!\p{L})(?:teas?|trà)(?!\p{L})/iu,
  /쌀국수|フォー|(?<!\p{L})(?:phở|pho|rice noodles?)(?!\p{L})/iu,
  /볶음밥|チャーハン|炒飯|(?<!\p{L})(?:fried rice|cơm (?:rang|chiên))(?!\p{L})/iu,
  /떡볶이|トッポッ?[キギ]|(?<!\p{L})(?:tteok[- ]?bokki|tokbokki|bánh gạo cay)(?!\p{L})/iu,
  /김밥|キンパ(?:プ)?|(?<!\p{L})(?:[gk]im[- ]?bap|cơm cuộn)(?!\p{L})/iu,
  /우동|うどん|ウドン|(?<!\p{L})udon(?!\p{L})/iu,
];
const itemName = new RegExp(menu.map(pattern => pattern.source).join("|"), "giu");
const separator = /(?<!\d)[,.]|[,.](?!\d)|[、，。;!?]|그리고|하고|(?<!っ)と|(?<!\p{L})(?:and|but|while|whereas|và|còn|nhưng)(?!\p{L})/giu;
const joint = /^(?:와|과|하고|이랑|랑|및|と|や|and|và)$/iu;

// In a menu list the final currency can also apply to earlier prices.
// Require a price-sized number immediately after each dish, not a serving count.
const menuPrice = /^(?:은|는요?|가| (?:có )?giá| là)?\s*(?:\d+\s*(?:천|만|억|nghìn|ngàn|triệu)|\d{1,3}(?:[.,]\d{3})+|\d{4,})\s*((?:원|동)(?=$|[^\p{L}]|입니다|이에요|이고|이요|씩)|(?:won|đồng|krw|vnd)(?!\p{L}))?/iu;
const priceLink = /^(?:이고|이며|하고)?\s*[,、;]?\s*(?:그리고|và|còn)?\s*$/iu;
export function expandMenuPrices(text: string) {
  if (!/원|동|won|đồng|krw|vnd/iu.test(text)) return text;
  const dishes = [...text.matchAll(itemName)];
  let unit: string | undefined;
  for (let i = dishes.length - 1; i >= 0; i--) {
    const start = dishes[i].index + dishes[i][0].length;
    const clause = text.slice(start, dishes[i + 1]?.index);
    const match = menuPrice.exec(clause);
    if (unit && match && !match[1] && priceLink.test(clause.slice(match[0].length))) {
      const end = start + match[0].trimEnd().length;
      text = `${text.slice(0, end)} ${unit}${text.slice(end)}`;
    } else {
      unit = match?.[1];
    }
  }
  return text;
}

function portions(text: string, comparePrices: boolean) {
  const matches = [...text.matchAll(itemName)];
  const parts = [];
  let start = 0;
  for (let i = 0; i < matches.length; i++) {
    const first = matches[i];
    let end = first.index + first[0].length;
    const names = [first[0]];
    // A shared predicate applies to both sides of “coffee and tea”, in either order.
    while (i + 1 < matches.length && joint.test(text.slice(end, matches[i + 1].index).trim())) {
      const other = matches[++i];
      names.push(other[0]);
      end = other.index + other[0].length;
    }
    const next = matches[i + 1];
    const divider = next && [...text.slice(end, next.index).matchAll(separator)].at(-1);
    const stop = divider ? end + divider.index : next?.index ?? text.length;
    const clause = text.slice(start, stop);
    const before = text.slice(start, first.index);
    const after = text.slice(end, stop);
    const prices = comparePrices ? itemPrices(clause, names.length) : undefined;
    for (const [position, name] of names.entries()) {
      const item = menu.find(pattern => pattern.test(name))!;
      parts.push({ item, clause, before, after, price: prices?.[position] });
    }
    start = stop + (divider?.[0].length ?? 0);
  }
  return parts;
}

const quantities = new Map<string, number>();
for (const series of ["한 두 세 네 다섯 여섯 일곱 여덟 아홉 열", "일 이 삼 사 오 육 칠 팔 구 십", "一 二 三 四 五 六 七 八 九 十",
  "ひと ふた みっ よっ いつ むっ なな やっ ここの とお", "하나 둘 셋 넷", "one two three four five six seven eight nine ten",
  "một hai ba bốn năm sáu bảy tám chín mười"]) {
  series.split(" ").forEach((token, index) => quantities.set(token, index + 1));
}
const count = `(?:\\d{1,3}|${[...quantities.keys()].join("|")})`;
const counter = "(?:개(?!월)|그릇|잔|인분|접시|병|杯|人前|個|つ|皿|本)";
const following = new RegExp(`^\\s*(?:은|는|을|를|이|가|도|を|は)?\\s*(?:(?:맵지 않게|(?:안 )?맵게) )?(${count})\\s*${counter}`, "iu");
const counterBefore = new RegExp(`(?<![\\p{L}\\d])(${count})\\s*${counter}\\s*(?:の|의)\\s*$`, "iu");
const prefixCount = `(?:\\d{1,3}|${[...quantities.keys()].filter(word => /^\p{Script=Latin}/u.test(word)).join("|")})`;
const serving = "(?:(?:small |medium |large )?(?:phần|bát|suất|tô|ly|cốc|đĩa|chai|bowls? of|servings? of|cups? of|glass(?:es)? of|plates? of) )?";
const modifiers = "(?:(?:the|this|that|small|medium|large|extra|iced|ice|cold|hot|warm|fresh|strong|weak|black|white|green|milk|jasmine|herbal|decaf|decaffeinated|sweet|unsweetened|sugar-free|non-spicy|not spicy|spicy|mild) ){0,4}";
const preceding = new RegExp(`(?<![\\p{L}\\d.,])(?<!mười )(?<!mươi )(${prefixCount}) ${serving}${modifiers}$`, "iu");
const singleServing = new RegExp(`\\ban? ${serving}${modifiers}$`, "iu");

function quantity({ before, after }: ReturnType<typeof portions>[number]) {
  const token = following.exec(after)?.[1] ?? /^\s*(?:을|를)?\s*(하나|둘|셋|넷)(?=[은는을를과와도]|(?![가-힣]))/u.exec(after)?.[1]
    ?? counterBefore.exec(before)?.[1] ?? preceding.exec(before)?.[1];
  if (token) return quantities.get(token.toLowerCase()) ?? Number(token);
}

function matchesQuantity(expected: number | undefined, part: ReturnType<typeof portions>[number]) {
  if (expected === undefined) return true;
  const stated = quantity(part);
  return stated === expected || (stated === undefined && expected === 1 && singleServing.test(part.before));
}

function heat(text: string) {
  if (/맵지\s*않|안\s*(?:맵|매워|매운)|맵게\s*(?:하지|만들지)\s*[마말]|순한\s*맛|辛く(?:しない|しません(?!か)|せず|ない|なく|ならない|ありません)|辛さ控えめ/iu.test(text)) return "mild";
  if (/(?<!\p{L})(?:không|đừng)\s+(?:(?:làm|cho|bỏ|thêm)\s+)?(?:(?:quá\s+)?cay|ớt(?!\s+chuông))(?!\p{L})|not\s+(?:too\s+)?spicy|non[- ]?spicy|\bmild\b|no\s+spice|(?:do not|don['’]t) make (?:[\p{L}-]+ ){0,5}spicy/iu.test(text)) return "mild";
  if (/맵게|매운|매워|辛く|辛い|(?<!\p{L})(?:spicy|cay)(?!\p{L})/iu.test(text)) return "spicy";
}

// "Not too spicy", or no chili followed by a request for heat, does not satisfy a plain "not spicy".
const notTooSpicy = /(?<!\p{L})(?:không|đừng)\s+(?:(?:làm|cho)\s+)?quá\s+cay(?!\p{L})/iu;
const asksForHeat = /(?<!(?<!\p{L})(?:không|đừng)\s+(?:(?:làm|cho|bỏ)\s+)?)(?<!\p{L})(?:làm|cho|thêm)\s+(?:(?:thật|hơi|rất)\s+)?(?:cay|ớt(?!\s+chuông))(?!\p{L})/iu;
const negatedHeat = /맵지\s*않|안\s*(?:맵|매워|매운)|맵게\s*(?:하지|만들지)\s*[마말]/gu;

function orderCheck(original: string, comparePrices: boolean) {
  const ingredients = ingredientCheck(original);
  const parts = portions(original, comparePrices);
  const mild = /맵지\s*않|안\s*맵|辛く(?:しない|しません(?!か)|ありません)|không\s+cay|not\s+spicy|non[- ]?spicy/iu.test(original);
  const orders = parts.map(part => ({
    item: part.item,
    count: quantity(part),
    spice: heat(part.clause),
    price: parts.length > 1 && part.price,
    ingredient: parts.length > 1 && ingredientCheck(part.clause),
  })).filter(order => order.item === stew || order.count !== undefined || order.spice || order.price || order.ingredient);
  if (!ingredients && !mild && !orders.length) return;
  const hedged = /너무|あまり|(?<!\p{L})(?:quá|too)(?!\p{L})/iu.test(original);
  const alsoSpicy = /맵|매운|매워|辛|spicy|(?<!\p{L})cay(?!\p{L})/iu.test(original.replace(negatedHeat, ""));
  return (text: string) => {
    if (ingredients?.(text) || (mild && (heat(text) !== "mild" ||
        (!hedged && notTooSpicy.test(text)) || (!alsoSpicy && asksForHeat.test(text))))) return true;
    const translated = portions(text, comparePrices);
    for (const order of orders) {
      const index = translated.findIndex(part => part.item === order.item &&
        (!order.spice || order.spice === heat(part.clause)) &&
        matchesQuantity(order.count, part) &&
        (!order.price || order.price === part.price) && (!order.ingredient || !order.ingredient(part.clause)));
      if (index === -1) return true;
      translated.splice(index, 1);
    }
    return false;
  };
}

export function meaningCheck(original: string, source: string, target: string) {
  original = original.normalize("NFKC").replace(/\s+/gu, " ");
  const sharedCurrency = (source === "ko" && target === "vi") || (source === "vi" && target === "ko");
  if (sharedCurrency) original = expandMenuPrices(original);
  const prices = voicePriceCheck(original, source, target);
  const menuLanguage = ["ko", "vi", "ja", "en"].includes(target);
  const order = menuLanguage && orderCheck(original, !!prices);
  const required: RegExp[] = [];
  if (menuLanguage) {
    if (/호안\s*[끼키]엠|hoàn kiếm/iu.test(original)) required.push(/호안\s*[끼키]엠|ho[aà]n ki[eế]m|ホアンキエム/iu);
    if (/동쑤언|đồng xuân/iu.test(original)) required.push(/동[쑤수][언안]|[đd][ồo]ng xu[âa]n|ドンスアン/iu);
  }
  const flight = /항공편|비행기|탑승|flight|chuyến bay|便/iu.test(original);
  const codes = original.match(/\b[A-Z]{2,3}[- ]?\d{2,6}(?![A-Za-z0-9]|:\d{2})/g)
    ?.filter(code => !/^(?:KRW|VND|USD|JPY|EUR|CNY)/.test(code) && (flight || !/^(?:AM|PM)\s?\d{2}$/.test(code))) ?? [];
  if (!required.length && !codes.length && !prices && !order) return;
  return (text: string) => {
    text = text.normalize("NFKC").replace(/\s+/gu, " ");
    if (sharedCurrency) text = expandMenuPrices(text);
    if (required.some(pattern => !pattern.test(text)) || prices?.(text) || (order && order(text))) return true;
    const outputCodes = text.toUpperCase().match(/[A-Z]{2,3}[- ]?\d{2,6}(?![A-Z0-9])/g) ?? [];
    return codes.some(code => !outputCodes.some(out => out.replace(/[- ]/g, "") === code.replace(/[- ]/g, "")));
  };
}
