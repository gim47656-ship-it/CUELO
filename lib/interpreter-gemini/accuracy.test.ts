import { expect, test } from "bun:test";
import { fastTranslationCheck } from "./accuracy";

test("ordinary conversation and ambiguous identifiers stream immediately", () => {
  for (const text of ["", "안녕하세요!", "길이 어디예요?", "이대로 쭉 가세요.", "커피 좋아해요?", "5G 잘 돼요?", "101동 3층으로 와 주세요.", "1203동에 가 주세요.", "다음 달에 만나요."]) {
    expect(fastTranslationCheck(text, "ko", "vi"), text).toBeUndefined();
  }
  expect(fastTranslationCheck("Không có đường nào đến đó.", "vi", "ko")).toBeUndefined();
});

test("a demonstrative or a job title is not a quantity", () => {
  for (const text of ["이 병 얼마예요?", "이 잔은 제 거예요.", "이 접시는 얼마예요?", "저는 사장이에요.", "구명 조끼 주세요.",
    "요즘 세대는 그래요.", "열대 과일 주세요."]) {
    expect(fastTranslationCheck(text, "ko", "vi"), text).toBeUndefined();
  }
  for (const text of ["두 병 주세요.", "2병 주세요."]) {
    verify("ko", "vi", text, "Cho tôi hai chai.", "Cho tôi ba chai.");
  }
});

function verify(from: string, to: string, text: string, good: string, ...wrong: string[]) {
  const reject = fastTranslationCheck(text, from, to);
  expect(reject?.(good), `${text} → ${good}`).toBe(false);
  for (const bad of wrong) expect(reject?.(bad), `${text} → ${bad}`).toBe(true);
}

test("price tiers, denominations, totals and omissions survive reordering", () => {
  verify("ko", "vi", "커피 1만, 차 2만 원입니다.", "Trà 20.000, cà phê 10.000 won.",
    "Cà phê 30.000, trà 20.000 won.", "Trà 10.000, cà phê 20.000 won.");
  verify("ko", "vi", "커피 1만, 차 2만 원입니다.", "Cà phê 10.000 và trà 20.000 won.", "Cà phê 30.000 và trà 20.000 won.");
  verify("vi", "ko", "Cà phê 10.000, còn trà 20.000 won.", "커피 1만이고 차 2만 원입니다.", "커피 3만이고 차 2만 원입니다.");
  verify("ko", "vi", "이건 하나에 3천 원이고 두 개에 5천 원이라는 거죠?",
    "Mua hai cái 5.000 won, một cái 3.000 won.", "Mua hai cái 3.000 won, một cái 5.000 won.", "Mua hai cái 5.000 won.");
  verify("vi", "ko", "Mua hai cái 5.000 won, một cái 3.000 won.", "한 개에 3천 원, 두 개에 5천 원.", "두 개에 3천 원, 한 개에 5천 원.");
  verify("ko", "vi", "한 개에 3천 원, 총 6천 원입니다.", "Tổng cộng 6.000 won, mỗi cái 3.000 won.", "Mỗi cái 6.000 won, tổng cộng 3.000 won.");
  verify("vi", "ko", "125.000 đồng", "12만 5천 동", "125,000원", "125,000", "15만 동");
  verify("ko", "vi", "500동 깎아 주세요.", "Giảm 500 đồng nhé.", "Giảm 500 won nhé.");
});

test("item quantities, heat and exclusions stay attached without prices", () => {
  verify("ko", "ja", "라면을 맵게 해 주세요.", "ラーメンは辛くしてください。", "ラーメンは辛くしません。");
  verify("ja", "ko", "砂糖を入れません。", "설탕을 안 넣어요.", "설탕을 넣어요.");
  verify("ko", "vi", "커피 두 잔, 차 한 잔 주세요.", "Cho tôi một ly trà và hai ly cà phê.", "Cho tôi hai ly trà và một ly cà phê.");
  verify("ko", "en", "김치찌개 두 개는 맵지 않게 해주시고, 라면 하나는 맵게 해주세요. 땅콩은 빼주세요.",
    "One spicy ramen without peanuts and two mild kimchi stews.", "One mild ramen without peanuts and two spicy kimchi stews.", "One spicy ramen with peanuts and two mild kimchi stews.");
  verify("ko", "en", "아이스 커피 한 잔 주세요.", "An iced coffee, please.", "Two iced coffees, please.");
  verify("vi", "ko", "Đừng cho đậu phộng nhé.", "땅콩은 넣지 마세요.", "땅콩을 꼭 넣어 주세요.");
});

test("standalone counters across scripts and spoken quantities", () => {
  verify("ko", "ja", "물 두 잔 주세요.", "水を二杯ください。", "水を三杯ください。");
  verify("ja", "ko", "水を二杯ください。", "물 두 잔 주세요.", "물 세 잔 주세요.");
  verify("ko", "vi", "두 개만 주세요.", "Cho tôi hai cái.", "Cho tôi ba cái.");
  verify("vi", "ko", "Hai chai nước.", "물 2병 주세요.", "물 한 병 주세요.");
  verify("ko", "vi", "12개 주세요.", "Mười hai cái.", "Mười ba cái.", "2");
  verify("vi", "ko", "Mười hai cái.", "12개", "2개");
  verify("vi", "ko", "Cho tôi ba phần.", "삼 인분 주세요.", "이 인분 주세요.");
  verify("ko", "vi", "삼인분 주세요.", "Cho tôi ba phần.", "Cho tôi hai phần.");
  verify("ko", "ja", "세 대입니다.", "3台です。", "2台です。");
  verify("ko", "ja", "세 명입니다.", "３人です。", "二人です。");
  verify("ko", "en", "세 명이에요.", "Three people.", "Two people.");
  verify("ko", "en", "두 개 주세요.", "Just two please.", "I would like three of these.");
  verify("ko", "vi", "고구마 2개 주세요.", "Cho tôi hai củ khoai lang.", "Cho tôi ba củ khoai lang.");
  verify("ko", "vi", "물 3잔 주세요.", "Cho tôi ba ly nước.", "Cho tôi nước.");
  verify("ko", "vi", "물 두 잔과 맥주 세 병 주세요.", "Cho tôi ba chai bia và hai ly nước.", "Cho tôi hai ly nước.");
  verify("en", "ko", "2 cups and 2 bottles", "두 잔과 두 병", "두 잔");
  verify("ja", "ko", "ふたつください。", "두개 주세요.", "세 개 주세요.");
});

test("clear digit and unit mismatches, not separator or scale changes", () => {
  verify("ko", "vi", "15,000", "15.000", "150.000", "1500");
  verify("vi", "ko", "15.000", "15,000", "15", "1,500");
  verify("ko", "ja", "３개", "3つ", "4個");
  verify("ko", "en", "2kg 주세요.", "2000 g please.", "2 g please.", "2 km please.");
  verify("ko", "en", "2 kg", "2000 grams", "2 pieces");
  verify("ko", "en", "30분", "0.5 hours", "30 seconds");
  verify("ko", "ja", "500엔", "500円", "5000円", "500ウォン");
});
