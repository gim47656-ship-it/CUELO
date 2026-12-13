import { expect, test } from "bun:test";
import { findTranslatorLanguage } from "../translator-languages";
import { guardVoiceTranslation, wrongVoiceLanguage } from "./output-language";
import type { InterpreterTextEvent } from "../translator-context";
const language = (code: string) => findTranslatorLanguage(code)!;

test("withhold unsafe details and retry from the original only once", async () => {
  for (const [from, to, original, bad, good] of [
    ["ko", "vi", "두 개 사면 만 원 빼 주세요.", "Bớt mười nghìn đồng nhé.", "Mua hai cái thì giảm 10.000 won nhé."],
    ["ko", "vi", "만 원 빼주세요.", "Bớt mười nghìn nhé.", "Giảm 10.000 KRW nhé."],
    ["ko", "vi", "죄송하지만 10,000원 깎아 주세요.", "Giảm 10.000 đồng giúp tôi nhé.", "Giảm 10.000 won nhé."],
    ["ko", "vi", "김치찌개 두 개 주세요.", "Cho tôi 12 phần canh kim chi.", "Cho tôi hai phần canh kim chi."],
    ["ko", "vi", "가격은 125,000동입니다.", "Giá là 125.000 won.", "Giá là 125.000 đồng."],
    ["ko", "vi", "500동 깎아 주세요.", "Giảm 500 won.", "Giảm 500 đồng."],
    ["ko", "vi", "14만 동이지.", "140.000 won.", "140.000 đồng."],
    ["ko", "vi", "김치찌개 두 개 주세요.", "Cho tôi mười hai phần canh kim chi.", "Cho tôi hai phần canh kim chi."],
    ["ko", "vi", "AM123 항공편이에요.", "Chuyến bay KE999.", "Chuyến bay AM123."],
    ["ko", "vi", "KE123: 탑승구가 어디예요?", "Cổng KE999 ở đâu?", "Cổng KE123 ở đâu?"],
    ["ko", "vi", "AM12 항공편이에요.", "Chuyến bay KE999.", "Chuyến bay AM12."],
    ["ko", "vi", "500동에 팔아요.", "Giá 500 won.", "Giá 500 đồng."],
    ["ko", "vi", "김치찌개 두 개 주세요.", "Cho tôi mười  hai phần canh kim chi.", "Cho tôi hai phần canh kim chi."],
    ["ko", "en", "설탕 빼고 만들어 주세요.", "Please make it with sugar.", "Please make it without sugar."],
    ["ko", "vi", "만 원 빼주세요.", "Giảm won nhé.", "Giảm 10.000 KRW nhé."],
    ["ko", "vi", "만 원 빼주세요.", "Giảm 20.000 won và 30.000 won.", "Giảm 10.000 KRW nhé."],
    ["ko", "vi", "설탕 없이 주세요.", "Có đường, không cay.", "Không đường nhé."],
    ["ja", "ko", "キムチチゲを二つ。", "김치찌개 하나와 물 두 개 주세요.", "김치찌개 두 개 주세요."],
    ["ja", "ko", "キムチチゲを二つ。辛くしないで。", "김치찌개 두 개 주세요.", "김치찌개 두 개, 맵지 않게 주세요."],
    ["ja", "ko", "キムチチゲを二つ。", "추천 메뉴 두 개 주세요.", "김치찌개 두 개 주세요."],
    ["ko", "vi", "설탕 없이 주세요.", "Cho đường vào nhé.", "Không đường nhé."],
    ["ko", "vi", "호안끼엠 호수로 가 주세요.", "Đến hồ nhé.", "Đến hồ Hoàn Kiếm nhé."],
    ["ko", "vi", "KE123 항공편이에요.", "Chuyến bay KE124.", "Chuyến bay KE123."],
  ]) {
    const seen: string[] = [];
    const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
      const text = retry ? good : bad;
      yield { type: "delta", text };
      yield { type: "done", text, source: from, target: to };
    };
    for await (const event of guardVoiceTranslation(attempt, language(from), language(to), original)) {
      if ("text" in event) seen.push(event.text);
    }
    expect(seen).toEqual([good, good]);
  }
});

test("preserve valid place transliterations and compound prices", async () => {
  for (const [from, to, original, good] of [
    ["vi", "ko", "50.000 đồng", "5만 동입니다."],
    ["vi", "ko", "125.000 đồng", "12만 5천 동"],
    ["vi", "ko", "Món này không cay.", "이 음식은 안 매워요."],
    ["ko", "en", "설탕 빼지 마세요.", "Please keep the sugar in."],
    ["ko", "en", "내일 AM 10:30에 로비에서 만나요.", "Meet me in the lobby tomorrow at 10:30 AM."],
    ["ko", "en", "설탕 빼면 안 돼요.", "Please keep the sugar in."],
    ["vi", "ko", "50.000 đồng", "5만 동이면 될까요?"],
    ["vi", "ko", "Giảm 500 đồng nhé.", "500동 깎아 주세요."],
    ["ko", "vi", "1203동에 가 주세요.", "Cho tôi đến tòa 1203."],
    ["ko", "vi", "백이십만 오천 원입니다.", "Là 1.205.000 won."],
    ["ko", "en", "설탕 빼 주지 마세요.", "Please keep the sugar in."],
    ["ko", "en", "내일 KST 10:30에 만나요.", "Let's meet tomorrow at 10:30 KST."],
    ["ko", "vi", "101동 3층으로 와 주세요.", "Đến tầng 3 tòa 101 nhé."],
    ["ko", "vi", "101동 입구에서 내려 주세요.", "Cho tôi xuống ở lối vào tòa 101."],
    ["ja", "ko", "砂糖抜きでお願いします。", "설탕 빼고 부탁드립니다."],
    ["vi", "ko", "125.000 đồng", "가격은 125,000동일 거예요."],
    ["vi", "ko", "Đến hồ Hoàn Kiếm nhé.", "호안끼엠 호수로 가 주세요."],
    ["ko", "vi", "12만 5천 원입니다.", "Giá là 125.000 won."],
    ["vi", "ko", "hai trăm năm mươi nghìn đồng", "25만 동입니다."],
  ]) {
    const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
      expect(retry).toBe(false);
      yield { type: "done", text: good, source: from, target: to };
    };
    const events = [];
    for await (const event of guardVoiceTranslation(attempt, language(from), language(to), original)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "done", text: good });
  }
});

test("a second missing price fails without publishing the rejected text", async () => {
  let calls = 0;
  const attempt = async function* (): AsyncGenerator<InterpreterTextEvent> {
    calls++;
    const text = "Tôi sẽ giảm giá cho bạn ngay bây giờ.";
    yield { type: "delta", text };
    yield { type: "done", text, source: "ko", target: "vi" };
  };
  await expect(guardVoiceTranslation(attempt, language("ko"), language("vi"), "만 원 빼주세요.").next()).rejects.toThrow("preserve");
  expect(calls).toBe(2);
});

test("the observed Japanese answer with a Korean closing is rejected for a Korean target", () => {
  expect(wrongVoiceLanguage("辛くしないでください。감사합니다.", language("ja"), language("ko"))).toBe(true);
});
test("all seven target scripts accept translated speech and reject the Korean source", () => {
  const values = { en: "Do not add peanuts.", vi: "Không cho đậu phộng.", ja: "ピーナッツを入れないでください。", th: "ไม่ใส่ถั่วลิสง", zh: "请不要放花生。", "zh-tw": "請不要放花生。" };
  for (const [target, text] of Object.entries(values)) {
    expect(wrongVoiceLanguage(text, language("ko"), language(target))).toBe(false);
    expect(wrongVoiceLanguage("땅콩은 넣지 마세요.", language("ko"), language(target))).toBe(true);
  }
  expect(wrongVoiceLanguage("땅콩은 넣지 마세요.", language("en"), language("ko"))).toBe(false);
});
test("numbers, names and genuinely shared short Latin or Han text remain ambiguous", () => {
  for (const text of ["1,200", "USD 10", "Uber"]) expect(wrongVoiceLanguage(text, language("ko"), language("ja"))).toBe(false);
  for (const text of ["Hilton", "New York", "USD 10"]) expect(wrongVoiceLanguage(text, language("en"), language("vi"))).toBe(false);
  expect(wrongVoiceLanguage("東京", language("zh"), language("ja"))).toBe(false);
  expect(wrongVoiceLanguage("東京", language("zh-tw"), language("ja"))).toBe(false);
  expect(wrongVoiceLanguage("Xin cảm ơn.", language("vi"), language("en"))).toBe(true);
});
test("a wrong prefix stops the first attempt before completion and retries only once", async () => {
  const calls: boolean[] = []; let returned = false;
  const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
    calls.push(retry);
    try {
      if (!retry) { yield { type: "delta", text: "辛くしないでください。감사합니다." }; throw new Error("wrong prefix was not stopped"); }
      yield { type: "delta", text: "맵지 않게 해 주세요. 감사합니다." };
      yield { type: "done", text: "맵지 않게 해 주세요. 감사합니다.", source: "ja", target: "ko" };
    } finally { if (!retry) returned = true; }
  };
  const events = [];
  for await (const event of guardVoiceTranslation(attempt, language("ja"), language("ko"), "辛くしないでください。감사합니다.")) events.push(event);
  expect(calls).toEqual([false, true]); expect(returned).toBe(true);
  expect(events.every(event => !("text" in event) || !/[ぁ-ヺ]/u.test(event.text))).toBe(true);
});
test("a short wrong answer is judged at done, not emitted below the prefix threshold", async () => {
  const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
    const text = retry ? "네." : "はい。";
    yield { type: "delta", text }; yield { type: "done", text, source: "ja", target: "ko" };
  };
  const events = [];
  for await (const event of guardVoiceTranslation(attempt, language("ja"), language("ko"), "はい。")) events.push(event);
  expect(events).toEqual([{ type: "delta", text: "네." }, { type: "done", text: "네.", source: "ja", target: "ko" }]);
});

test("a later wrong-language continuation is not appended and the retry replaces the accepted prefix", async () => {
  const prefix = "맵지 않게 해 주세요. 감사합니다.";
  const wrong = "辛くしないでください。もう一度お願いします。どうもありがとうございます。";
  const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
    yield { type: "delta", text: prefix };
    if (!retry) yield { type: "delta", text: wrong };
    yield { type: "done", text: retry ? prefix : prefix + wrong, source: "ja", target: "ko" };
  };
  const events = [];
  for await (const event of guardVoiceTranslation(attempt, language("ja"), language("ko"), wrong)) events.push(event);
  expect(events).toEqual([{ type: "delta", text: prefix }, { type: "done", text: prefix, source: "ja", target: "ko" }]);
});
test("upstream/auth exceptions are propagated without a language retry", async () => {
  let calls = 0;
  const attempt = async function* (): AsyncGenerator<InterpreterTextEvent> { calls++; throw new Error("auth"); };
  const consume = async () => { for await (const event of guardVoiceTranslation(attempt, language("ja"), language("ko"), "こんにちは")) void event; };
  await expect(consume()).rejects.toThrow("auth");
  expect(calls).toBe(1);
});

test("a copied place or dish name neither aborts the stream nor swallows the translated clause", async () => {
  for (const [from, to, original, translation] of [
    ["en", "ko", "Take me to InterContinental Seoul COEX.", "InterContinental Seoul COEX로 가 주세요."],
    ["en", "ko", "Take me to citizenM London Bankside.", "citizenM London Bankside로 가 주세요."],
    ["en", "ja", "Universal Studios Japan, please.", "Universal Studios Japan までお願いします。"],
    ["en", "vi", "Grand Hyatt Tokyo, please.", "Grand Hyatt Tokyo, làm ơn."],
    ["en", "vi", "Grand Hyatt Tokyo.", "Khách sạn Grand Hyatt Tokyo."],
    ["en", "vi", "grand hyatt tokyo, please.", "Grand Hyatt Tokyo, làm ơn."],
    ["en", "vi", "grand hyatt tokyo, please.", "Làm ơn cho tôi đến Grand Hyatt Tokyo."],
    ["en", "vi", "grand hyatt tokyo, thank you.", "Grand Hyatt Tokyo, cảm ơn."],
    ["vi", "en", "Cho hai tô phở bò.", "I would like two bowls of phở bò."],
    ["vi", "en", "Cho em đi sân bay Đà Nẵng.", "Please take me to Đà Nẵng Airport."],
    ["en", "ko", "Take me to the St. Regis Hotel.", "St. Regis Hotel로 가 주세요."],
    ["en", "ko", "take me to inter continental seoul coex", "InterContinental Seoul COEX로 가 주세요."],
    ["en", "ko", "Do you have the iPhone 15 Pro Max 256GB?", "iPhone 15 Pro Max 256GB 있어요?"],
    ["vi", "en", "Cho tôi phở bò.", "Phở bò, please."],
    ["vi", "en", "Đi sân bay Đà Nẵng.", "To Đà Nẵng Airport."],
    ["vi", "ko", "Cho tôi Phở Bò Huế.", "Phở Bò Huế 줘요."],
    ["vi", "ko", "Cho tôi bún bò Huế.", "bún bò Huế 줘요."],
    ["vi", "en", "Phở bò. Không hành.", "Phở bò. No onions."],
    ["vi", "en", "Bún bò Huế, làm ơn.", "Bún bò Huế, please."],
    ["en", "ko", "iPhone 15 Pro Max. How much is it?", "iPhone 15 Pro Max 얼마예요?"],
    ["en", "ko", "citizenM London Bankside. Please hurry.", "citizenM London Bankside로 서둘러 주세요."],
    ["en", "ko", "Take me to the St. Regis Dubai, The Palm.", "St. Regis Dubai, The Palm으로 가 주세요."],
  ]) {
    const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
      expect(retry).toBe(false);
      for (const text of translation) yield { type: "delta", text };
      yield { type: "done", text: translation, source: from, target: to };
    };
    const events = [];
    for await (const event of guardVoiceTranslation(attempt, language(from), language(to), original)) events.push(event);
    expect(events.filter(e => e.type === "delta").map(e => e.text).join("")).toBe(translation);
    expect(events.at(-1)).toMatchObject({ type: "done", text: translation });
  }
});

test("a withheld name completed only in the final event appends to the visible prefix exactly once", async () => {
  const prefix = "내일 아침에 거기로 가 주세요. ";
  const text = prefix + "InterContinental Seoul COEX로요.";
  const attempt = async function* (): AsyncGenerator<InterpreterTextEvent> {
    yield { type: "delta", text: prefix + "Inter" };
    yield { type: "delta", text: "Continental Se" };
    yield { type: "done", text, source: "en", target: "ko" };
  };
  const stream = guardVoiceTranslation(attempt, language("en"), language("ko"), "Please take me to InterContinental Seoul COEX tomorrow morning.");
  expect((await stream.next()).value).toEqual({ type: "delta", text: prefix });
  expect((await stream.next()).value).toEqual({ type: "delta", text: text.slice(prefix.length) });
  expect((await stream.next()).value).toMatchObject({ type: "done", text });
});

for (const tail of ["Ritz-Carlton Se", "“Ritz-Carlton Se"]) test(`a split name preserves the translated prefix: ${tail}`, async () => {
  const prefix = "내일 아침에 거기로 가 주세요. ";
  const attempt = async function* (): AsyncGenerator<InterpreterTextEvent> {
    yield { type: "delta", text: prefix + tail };
    throw new Error("read past the prefix");
  };
  const stream = guardVoiceTranslation(attempt, language("en"), language("ko"), "Take me to the Ritz-Carlton Seoul tomorrow.");
  expect((await stream.next()).value).toEqual({ type: "delta", text: prefix });
  await stream.return(undefined);
});

test("a Latin source echo still fails even when it contains a shared name", async () => {
  for (const [from, to, original, closing] of [
    ["en", "ko", "Please take me to Seoul Station.", ""],
    ["vi", "en", "Tôi muốn đi đến sân bay Đà Nẵng.", ""],
    ["en", "vi", "No ice. No sugar. Thanks.", ""],
    ["en", "ko", "No Smoking Allowed.", " 네."],
    ["vi", "ko", "Tôi muốn đi đến sân bay Đà Nẵng.", " 감사합니다."],
    ["vi", "en", "Mời ngồi.", " Enjoy yourself."],
    ["en", "ko", "No Smoking Allowed", " 네"],
    ["en", "ko", "Please take me to Seoul Station", " - 서울역으로 가 주세요"],
    ["vi", "en", "Tôi muốn đi đến sân bay Đà Nẵng", ", I want to go to Da Nang airport"],
    ["vi", "en", "Mời ngồi", " - please have a seat"],
  ]) {
    const calls: boolean[] = [];
    const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
      calls.push(retry);
      yield { type: "delta", text: original + closing };
      yield { type: "done", text: original + closing, source: from, target: to };
    };
    const stream = guardVoiceTranslation(attempt, language(from), language(to), original);
    await expect(stream.next()).rejects.toThrow("wrong target language");
    expect(calls).toEqual([false, true]);
  }
});

test("echoed source sentences cannot be hidden by a translated closing", async () => {
  for (const [from, to, original, mixed, translated] of [
    ["vi", "ko", "Tôi muốn đi đến sân bay Đà Nẵng", "Tôi muốn đi đến sân bay Đà Nẵng - 다낭 공항에 가고 싶습니다", "다낭 공항에 가고 싶습니다."],
    ["vi", "en", "Tôi bị dị ứng đậu phộng. Cảm ơn.", "Tôi bị dị ứng đậu phộng. Thank you.", "I'm allergic to peanuts. Thank you."],
    ["vi", "en", "Tôi bị dị ứng đậu phộng, cảm ơn.", "Tôi bị dị ứng đậu phộng. Thank you.", "I'm allergic to peanuts. Thank you."],
    ["vi", "ko", "Tôi bị dị ứng đậu phộng và trứng.", "Tôi bị dị ứng đậu phộng. 계란도요.", "땅콩과 계란에 알레르기가 있어요."],
    ["en", "vi", "Avoid penicillin. Thank you.", "Avoid penicillin. Cảm ơn.", "Tránh penicillin. Cảm ơn."],
    ["vi", "en", "Không đường. Cảm ơn.", "Không đường. Thank you.", "No sugar. Thank you."],
    ["en", "vi", "Congratulations…", "Congratulations… Chúc mừng!", "Chúc mừng!"],
    ["en", "vi", "Congratulations! Thank you.", "Congratulations! Cảm ơn.", "Chúc mừng! Cảm ơn."],
    ["en", "vi", "Avoid penicillin. Thank you.", "Avoid Penicillin. Cảm ơn.", "Tránh penicillin. Cảm ơn."],
    ["en", "vi", "Congratulations — thank you!", "Congratulations — Cảm ơn!", "Chúc mừng — cảm ơn!"],
    ["vi", "en", "Tôi bị dị ứng đậu phộng — cảm ơn.", "Tôi bị dị ứng đậu phộng — Thank you.", "I'm allergic to peanuts — thank you."],
    ["en", "vi", "No ice. No sugar. Thanks.", "No ice. No sugar. Thanks. Cảm ơn.", "Không đá. Không đường. Cảm ơn."],
    ["vi", "ko", "Tôi muốn đi đến sân bay Đà Nẵng.", "Tôi muốn đi sân bay Đà Nẵng 감사합니다", "다낭 공항에 가고 싶습니다."],
  ]) {
    for (const chunks of [[mixed], Array.from(mixed)]) {
      const calls: boolean[] = [];
      const attempt = async function* (retry: boolean): AsyncGenerator<InterpreterTextEvent> {
        calls.push(retry);
        for (const text of retry ? [translated] : chunks) yield { type: "delta", text };
        yield { type: "done", text: retry ? translated : mixed, source: from, target: to };
      };
      const events = [];
      for await (const event of guardVoiceTranslation(attempt, language(from), language(to), original)) events.push(event);
      expect(calls).toEqual([false, true]);
      expect(events.filter(e => e.type === "delta").map(e => e.text).join("")).toBe(translated);
      expect(events.at(-1)).toMatchObject({ type: "done", text: translated });
    }
  }
});
