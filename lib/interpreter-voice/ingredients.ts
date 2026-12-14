// Only bind an instruction adjacent to the named ingredient or a coordinated list.
// A negation elsewhere ("có đường, không cay") says nothing about the sugar.
const ingredients = [
  /설탕|무가당|砂糖|無糖|\b(?:sugar|unsweetened)\b|(?<!\p{L})đường(?!\p{L})/iu,
  /땅콩|ピーナッツ|落花生|\bpeanuts?\b|(?<!\p{L})(?:đậu phộng|lạc)(?!\p{L})/iu,
  /고수(?![가-힣]*님)|パクチー|コリアンダー|\b(?:cilantro|coriander)\b|(?<!\p{L})(?:rau mùi|ngò rí|ngò)(?!\p{L})/iu,
  /해산물|해물|魚介類?|海鮮|シーフード|\bseafood\b|(?<!\p{L})hải sản(?!\p{L})/iu,
];
const names = new RegExp(ingredients.map(pattern => pattern.source).join("|"), "giu");
const join = /^(?:와|과|하고|이랑|랑|및|と|や|and|or|nor|và|hoặc|hay|、|,)$/iu;
const street = /^(?:nào|đi|đến|tới|vào|ra|phố|một chiều|tắt|cao tốc|sắt|bộ|lối)(?!\p{L})/iu;

function intent(before: string, name: string, after: string) {
  if (/^(?:무가당|無糖|unsweetened)$/iu.test(name)) return "omit";
  if (/^đường$/iu.test(name) && street.test(after) && !/(?:cho|thêm|bỏ)($| vào$)/iu.test(before)) return;
  if (/^[가-힣]/u.test(name)) {
    const tail = after.replace(/^(?:은|는|을|를|도|만|이|가|좀|꼭|절대|아예|전혀|제발|\s)+/u, "");
    if (/^(?:빼|빼내|제외하)(?:\s*주)?\s*(?:지\s*(?:마|말|않)|면\s*안)/u.test(tail)) return "keep";
    if (/^(?:넣|넣어\s*주|추가하|추가해\s*주)지\s*(?:마|말|않)|^(?:안\s*넣|넣으면\s*안|들어가면\s*안)/u.test(tail)) return "omit";
    if (/^(?:없(?:이|는|게)|빼(?:\s*(?:주|줘|고|서|세요|달라)|$|[.!?])|뺀|제외해|제외하(?:고|세요))/u.test(tail)) return "omit";
    if (/^(?:넣어|넣고|넣으세요|넣습니다|추가해|그대로|있는|들어간|넣은)/u.test(tail)) return "keep";
    return;
  }
  if (/^[\p{Script=Katakana}\p{Script=Han}]/u.test(name)) {
    const tail = after.replace(/^(?:を|は|も|だけ|\s)+/u, "");
    if (/^(?:抜き|除き|使い|入れ)ませんか/u.test(tail)) return;
    if (/^(?:抜かない|除かない|抜きません|除きません|入り|あり|有り|入った|そのまま)/u.test(tail)) return "keep";
    if (/^(?:抜き|ぬき|抜いて|なし|無し|入れない|入れず|入れては(?:いけ|だめ)|除いて|使わない|(?:入れ|使い)ません)/u.test(tail)) return "omit";
    if (/^(?:入れて|入れます)/u.test(tail)) return "keep";
    return;
  }
  const prefix = before.replace(/(?:\b(?:any|the|some|all|added|extra)|một chút|bất kỳ)$/iu, "").trimEnd();
  if (/^out\b/iu.test(after) && /\b(?:leave|take)$/iu.test(prefix)) {
    return /\b(?:do not|don['’]t|never) (?:leave|take)$/iu.test(prefix) ? "keep" : "omit";
  }
  if (/^[,.!;]\s*(?:so )?(?:please )?(?:leave|take) (?:it|them) out\b/iu.test(after)) return "omit";
  if (/\b(?:do not|don['’]t|never)\s+(?:omit|remove|exclude|leave out|skip)$|(?<!\p{L})(?:không|đừng)\s+(?:loại bỏ|bỏ đi|bớt)$/iu.test(prefix)) return "keep";
  if (/^-?free\b/iu.test(after) || /\b(?:no|without|omit|remove|exclude|leave out|hold|skip|avoid|(?:do not|don['’]t|never)\s+(?:need to )?(?:add|put|use|include|want))$/iu.test(prefix)) return "omit";
  if (/(?<!\p{L})(?:(?:không|đừng)(?:\s+(?:cho|thêm|bỏ|có|dùng|để|muốn|sử dụng|cần|cho thêm))?|loại bỏ|bỏ bớt)$/iu.test(prefix)) return "omit";
  if (/\b(?:with|include|add|put|keep|use|want|leave in)$|(?<!\p{L})(?:có|cho|thêm|dùng|giữ|giữ nguyên)$/iu.test(prefix)) return "keep";
}

function requests(text: string) {
  const facts = new Set<string>();
  const matches = [...text.matchAll(names)];
  let start = 0;
  for (let i = 0; i < matches.length; i++) {
    const first = matches[i];
    let last = first;
    const group = [first[0]];
    while (i + 1 < matches.length && join.test(text.slice(last.index + last[0].length, matches[i + 1].index).trim())) {
      last = matches[++i];
      group.push(last[0]);
    }
    const before = text.slice(start, first.index).trimEnd();
    start = last.index + last[0].length;
    const after = text.slice(start, matches[i + 1]?.index).trimStart();
    for (const name of group) {
      const action = intent(before, name, after);
      if (action) facts.add(`${ingredients.findIndex(pattern => pattern.test(name))}:${action}`);
    }
  }
  return facts;
}

export function ingredientCheck(original: string) {
  const expected = requests(original);
  if (!expected.size) return;
  return (text: string) => {
    const actual = requests(text);
    if (actual.size !== expected.size) return true;
    for (const fact of expected) if (!actual.has(fact)) return true;
    return false;
  };
}
