import { expect, test } from "bun:test";
import { findTranslatorLanguage } from "../translator-languages";
import { guardVoiceTranslation, wrongVoiceLanguage } from "./output-language";
import type { InterpreterTextEvent } from "../translator-context";
const language = (code: string) => findTranslatorLanguage(code)!;

test("withhold unsafe details and retry from the original only once", async () => {
  for (const [from, to, original, bad, good] of [
    ["ko", "vi", "커피 1만, 차 2만 원입니다.", "Cà phê 30.000, trà 20.000 won.", "Cà phê 10.000 won, trà 20.000 won."],
    ["vi", "ko", "Cà phê 10.000, trà 20.000 won.", "커피 2만, 차 1만 원입니다.", "차 2만, 커피 1만 원입니다."],
    ["ko", "ja", "라면을 맵게 해 주세요.", "ラーメンは辛くしません。", "ラーメンは辛くしてください。"],
    ["ja", "ko", "砂糖を入れません。", "설탕을 넣어요.", "설탕을 안 넣어요."],
    ["ja", "ko", "砂糖を抜きません。", "설탕을 빼 주세요.", "설탕을 넣어 주세요."],
    ["ko", "vi", "설탕은 넣지 말고 땅콩은 넣어 주세요.", "Thêm đường, không đậu phộng.", "Thêm đậu phộng, không đường."],
    ["ko", "en", "설탕을 빼지 마세요.", "Please leave out the sugar.", "Please keep the sugar in."],
    ["ko", "en", "설탕은 빼 주지 마세요.", "Without sugar, please.", "Please don't remove the sugar."],
    ["ko", "en", "땅콩과 고수는 빼 주세요.", "No peanuts, add cilantro.", "Without cilantro or peanuts, please."],
    ["ko", "ja", "해산물은 넣지 말아 주세요.", "魚介類を入れてください。", "魚介類を入れないでください。"],
    ["vi", "ko", "Đừng cho đậu phộng nhé.", "땅콩을 꼭 넣어 주세요.", "땅콩은 넣지 마세요."],
    ["en", "ko", "Do not add any sugar.", "설탕을 넣어 주세요.", "설탕은 빼 주세요."],
    ["ja", "ko", "砂糖は抜かないでください。", "설탕 없이 주세요.", "설탕을 빼지 말아 주세요."],
    ["ko", "vi", "한 개에 3천 원, 총 6천 원입니다.", "Mỗi cái 6.000 won, tổng cộng 3.000 won.", "Tổng cộng 6.000 won, mỗi cái 3.000 won."],
    ["ko", "en", "설탕을 빼 주세요.", "No sugar, then add sugar.", "Please leave the sugar out."],
    ["ko", "vi", "설탕을 빼주세요.", "Cho đường vào nhé.", "Không cho đường vào nhé."],
    ["ko", "vi", "떡볶이는 3천 원, 김밥은 5천 원입니다.", "Tteokbokki 5.000 won, kimbap 3.000 won.", "Kimbap 5.000 won, tteokbokki 3.000 won."],
    ["ko", "vi", "쌀국수는 5만 동, 볶음밥은 4만 동이에요.", "Phở 50k, cơm chiên 40k.", "Phở 50.000đ, cơm chiên 40k đ."],
    ["ko", "ja", "떡볶이는 맵게, 우동은 안 맵게 해 주세요.", "トッポッキは辛くしないで、うどんは辛くしてください。", "うどんは辛くしないで、トッポッキは辛くしてください。"],
    ["ko", "ja", "김치찌개는 안 맵게 두 개, 라면은 맵게 한 개 주세요.", "辛くないキムチチゲを1つ、辛いラーメンを2つください。", "辛くないキムチチゲを2つ、辛いラーメンを1つください。"],
    ["ko", "ja", "라면 두 그릇 주세요.", "1杯のラーメンをください。", "2杯のラーメンをください。"],
    ["ko", "en", "땅콩 알레르기가 있어서 땅콩은 빼 주세요.", "I have a peanut allergy, so please add peanuts.", "I'm allergic to peanuts, so please leave them out."],
    ["ko", "vi", "커피는 3천원, 차는 5천원이에요.", "Cà phê 5.000 won và trà 3.000 won.", "Cà phê 3.000 won và trà 5.000 won."],
    ["vi", "ko", "Trà 30.000 đồng, cà phê 50.000 đồng.", "차는 5만 동, 커피는 3만 동.", "커피는 5만 동이고 차는 3만 동이에요."],
    ["ko", "ja", "라면과 김치찌개는 맵게 해 주세요.", "キムチチゲは辛くして、ラーメンは辛くしないでください。", "キムチチゲとラーメンは辛くしてください。"],
    ["ko", "vi", "커피와 차는 각각 3천 원입니다.", "Trà và cà phê mỗi loại 3.000 đồng.", "Trà và cà phê mỗi loại 3.000 won."],
    ["ko", "vi", "커피와 차는 각각 3천 원, 5천 원입니다.", "Trà và cà phê lần lượt có giá 3.000 won và 5.000 won.", "Trà 5.000 won và cà phê 3.000 won."],
    ["ko", "vi", "커피 3천 원, 차 5천 원, 모두 8천 원입니다.", "Cà phê 3.000 won, trà 8.000 won, tổng cộng 5.000 won.", "Trà 5.000 won, cà phê 3.000 won, tổng cộng 8.000 won."],
    ["ko", "vi", "한 개에 3천 원, 총 6천 원입니다.", "Mỗi cái 6.000 won, 3.000 won.", "Mỗi cái 3.000 won, 6.000 won tất cả."],
    ["ko", "vi", "이거 하나에 3천 원, 두 개에 5천 원.", "Mua hai cái 3.000 won, một cái 5.000 won.", "Mua hai cái 5.000 won, một cái 3.000 won."],
    ["ko", "vi", "커피 두 잔, 차 한 잔 주세요.", "Cho tôi một ly cà phê và hai ly trà.", "Cho tôi một ly trà và hai ly cà phê."],
    ["ko", "en", "아이스 커피 두 잔 주세요.", "One iced coffee, please.", "Two iced coffees, please."],
    ["ko", "en", "아이스 커피 한 잔 주세요.", "Two iced coffees, please.", "An iced coffee, please."],
    ["ko", "en", "따뜻한 차 두 잔 주세요.", "A cup of hot tea, please.", "Two cups of hot tea, please."],
    ["ko", "en", "커피는 설탕을 빼고 차는 설탕을 넣어 주세요.", "Tea without sugar and coffee with sugar.", "Tea with sugar and coffee without sugar."],
    ["ja", "ko", "キムチチゲは辛くしないで、ラーメンは辛くしてください。", "김치찌개는 맵게 라면은 안 맵게 해 주세요.", "라면은 맵게 하고 김치찌개는 안 맵게 해 주세요."],
    ["ko", "en", "김치찌개 두 개는 맵지 않게, 라면 하나는 맵게 해주세요.", "Two spicy kimchi stews and one mild ramen.", "One spicy ramen and two mild kimchi stews."],
    ["ko", "ja", "김치찌개는 맵지 않게, 라면은 맵게 해주세요.", "キムチチゲは辛くしないで、ラーメンをください。", "辛くないキムチチゲと辛いラーメンをください。"],
    ["ko", "vi", "쌀국수는 안 맵게, 볶음밥은 맵게 주세요.", "Phở cay, cơm chiên không cay.", "Cơm chiên cay, phở không cay."],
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
    ["vi", "ko", "Không có đường nào đến đó.", "거기까지 가는 길이 없어요."],
    ["ko", "en", "설탕은 얼마예요?", "How much is sugar?"],
    ["ko", "en", "땅콩 알레르기가 있어요.", "I'm allergic to peanuts."],
    ["ko", "vi", "커피 3,000원, 차 5,000원.", "Trà 5.000 KRW, cà phê 3 nghìn won."],
    ["ko", "en", "이 커피 주세요.", "I'd like this coffee."],
    ["ko", "en", "김치찌개 두 그릇 주세요.", "Two bowls of kimchi stew, please."],
    ["ko", "en", "아이스 커피 두 잔 주세요.", "Two cups of iced coffee, please."],
    ["ko", "en", "뜨거운 녹차 두 잔 큰 컵으로 주세요.", "Two large cups of hot green tea, please."],
    ["ko", "en", "설탕을 빼 주세요.", "Sugar-free, please."],
    ["en", "ko", "With sugar, no peanuts, please.", "설탕을 넣고 땅콩은 빼 주세요."],
    ["ko", "ja", "김치찌개는 맵지 않게 라면은 맵게 해 주세요.", "キムチチゲは辛くしないで、ラーメンは辛くしてください。"],
    ["ko", "vi", "커피 두 잔은 3천 원, 차 한 잔은 5천 원입니다.", "Một ly trà 5.000 won, hai ly cà phê 3.000 won."],
    ["ko", "en", "김치찌개는 맵지 않게, 라면은 맵게 해 주세요.", "Please don't make the kimchi stew spicy, but make the ramen spicy."],
    ["ko", "en", "이 커피 두 잔 주세요.", "Two cups of this coffee, please."],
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
