// A price may be spoken in Korean and written with Vietnamese grouping.
// Restrict comparisons to single KRW/VND prices, never infer exchange rates.
const amount = /(?<![\p{L}\d.,])(?:(\d{1,3}(?:[.,]\d{3})+|\d+)\s*(만|천|nghìn|ngàn)?|([일이삼사오육칠팔구십]?)(만|천)|((?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)(?:\s+mươi)?)\s+(nghìn|ngàn))\s*(원|동(?![가-힣])|won\b|krw\b|vnd\b|đồng(?!\p{L})|ウォン|ドン|₩|₫)?/gu;
const digits = ["", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín", "mười"];
function amounts(text: string) {
  const prices = [], bare = [];
  const normalized = text.normalize("NFKC").toLowerCase()
    .replace(/(₩|₫|\bkrw|\bvnd)\s*(\d+(?:[.,]\d{3})*(?:만|천)?)/gu, "$2 $1")
    .replace(/(?<![\p{L}\d])(\d+)만\s*(\d+)천\s*(?=[원동])/gu,
      (_, high, low) => String(Number(high) * 10000 + Number(low) * 1000))
    .replace(/([천만\d])\s*동(?!물|네|안|작|쪽|행|화|생|전|급|영상)/gu, "$1 동 ");
  // Do not compare a compound price by its final component alone.
  if (/(?<!\p{L})[일이삼사오육칠팔구십백천만억\d]*[억만천백십]\s+[일이삼사오육칠팔구십\d]|(?:trăm|triệu|mươi|mười)\s+(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|\d)/u.test(normalized)) {
    return { prices: [], bare: [] };
  }
  for (const match of normalized.matchAll(amount)) {
    const [, number, scale, korean, unit, vietnamese, thousand, currency] = match;
    if (!currency && !number && !thousand) continue;
    if (currency === "동" && number && !scale && number.length <= 4 &&
        !/가격|요금|금액|베트남|깎|할인|결제|지불|팔|판매|구매|싸다|비싸|거스름|지폐|환전|얼마/u.test(text) &&
        (/\d동/u.test(text) || /아파트|건물|동쪽|번지|현관|입구|층|\d호/u.test(text))) continue;
    const value = number ? Number(number.replace(/[.,]/g, "")) : vietnamese ?
      digits.indexOf(vietnamese.split(/\s/u)[0]) * (vietnamese.endsWith("mươi") ? 10 : 1) :
      korean ? "일이삼사오육칠팔구십".indexOf(korean) + 1 : 1;
    const multiplier = scale ?? unit ?? thousand;
    const total = value * (multiplier === "만" ? 10000 : multiplier ? 1000 : 1);
    if (!Number.isSafeInteger(total)) continue;
    if (!currency) bare.push(total);
    else {
      prices.push({ total, won: /^(원|won|krw|ウォン|₩)$/u.test(currency) });
    }
  }
  return { prices, bare };
}

export function priceMismatch(original: string, translated: string) {
  const { prices } = amounts(original);
  if (prices.length !== 1) return false;
  const [a] = prices, b = amounts(translated);
  if (b.prices.length === 1) {
    const [other] = b.prices;
    return a.won !== other.won || a.total !== other.total;
  }
  return !b.prices.length && a.won && /원|₩/u.test(original) && b.bare.includes(a.total) &&
    /nghìn|ngàn|giá|tiền|bớt|giảm|^\s*[\d.,]+\s*$/iu.test(translated) &&
    !/won|krw|vnd|đồng|₩|₫|ウォン|원|円|yen|dollar|달러|유로|[$€¥]/iu.test(translated);
}

const noSpice = /맵지\s*않|안\s*맵|辛くしない|không\s+cay|not\s+spicy|non-spicy/iu;
const mild = /맵지\s*않|안\s*(?:맵|매워|매운)|맵게\s*(?:하지|만들지)\s*[마말]|순한\s*맛|辛くしない|辛さ控えめ|辛くない|không\s+(?:làm\s+)?cay|đừng\s+(?:làm\s+)?cay|not\s+spicy|non-spicy|\bmild\b|no\s+spice/iu;
const stew = /김치\s*찌개|キムチ\s*チゲ|kim\s*chi\s*(?:jjigae|stew|soup)|(?:canh|lẩu)\s+kim\s*chi/iu;
const twoStews = new RegExp(String.raw`(?:${stew.source})\s*(?:를|을|を|は)?\s*(?:두\s*(?:개|그릇|인분)|둘|二つ|ふたつ|二人前|二杯|2\s*(?:개|그릇|인분|つ|人前|杯))|(?<![\p{L}\d])(?<!mười\s)(?<!mươi\s)(?:hai|two|2)\s+(?:(?:phần|bát|suất|tô|bowls? of|servings? of)\s+)?(?:${stew.source})`, "iu");

export function meaningCheck(original: string, source: string, target: string) {
  original = original.replace(/\s+/gu, " ");
  const required: RegExp[] = [];
  if (["ko", "vi", "ja", "en"].includes(target)) {
    if (noSpice.test(original)) required.push(mild);
    if (stew.test(original)) {
      required.push(stew);
      if (twoStews.test(original)) required.push(twoStews);
    }
    if (/설탕\s*(?:없이|빼\s*(?:주|줘|고|서|세요))|砂糖抜き|không đường|\b(?:no|without) sugar\b/iu.test(original) &&
        !/설탕[^.!?。]{0,24}(?:지\s*(?:마|말|않)|면\s*안)/u.test(original)) {
      required.push(/무가당|無糖|(?:설탕|당분)(?:은|을|이)?\s*(?:없이|빼\s*(?:주(?!\s*지)|줘|고|서|세요)|넣지\s*(?:마|말|않))|砂糖(?:抜き|を?入れない)|(?:không|đừng)\s+(?:(?:cho|thêm|bỏ|có)\s+)?đường|\b(?:no|without|omit)\s+(?:any\s+)?sugar\b|sugar[- ]free/iu);
    }
    if (/호안\s*[끼키]엠|hoàn kiếm/iu.test(original)) required.push(/호안\s*[끼키]엠|ho[aà]n ki[eế]m|ホアンキエム/iu);
    if (/동쑤언|đồng xuân/iu.test(original)) required.push(/동[쑤수][언안]|[đd][ồo]ng xu[âa]n|ドンスアン/iu);
  }
  const flight = /항공편|비행기|탑승|flight|chuyến bay|便/iu.test(original);
  const codes = original.match(/\b[A-Z]{2,3}[- ]?\d{2,6}(?![A-Za-z0-9]|:\d{2})/g)
    ?.filter(code => !/^(?:KRW|VND|USD|JPY|EUR|CNY)/.test(code) && (flight || !/^(?:AM|PM)\s?\d{2}$/.test(code))) ?? [];
  const prices = ["ko", "vi"].includes(source) && ["ko", "vi"].includes(target) ? amounts(original).prices : [];
  if (!required.length && !codes.length && prices.length !== 1) return;
  return (text: string) => {
    text = text.replace(/\s+/gu, " ");
    if (required.some(pattern => !pattern.test(text))) return true;
    if (prices.length === 1) {
      const result = amounts(text);
      if (result.prices.length !== 1) return true;
      const [expected] = prices;
      if (expected.total !== result.prices[0].total || expected.won !== result.prices[0].won) return true;
    }
    const outputCodes = text.toUpperCase().match(/[A-Z]{2,3}[- ]?\d{2,6}(?![A-Z0-9])/g) ?? [];
    return codes.some(code => !outputCodes.some(out => out.replace(/[- ]/g, "") === code.replace(/[- ]/g, "")));
  };
}
