import assert from "node:assert/strict";
import test from "node:test";
import { priceMismatch, voicePriceCheck } from "./prices";

const check = (ko: string) => voicePriceCheck(ko, "ko", "vi");

test("multiple explicit prices keep currency and multiplicity in any order", () => {
  const source = "커피는 3천 원, 차는 5천 원입니다.";
  const reject = check(source);
  const bad = "Cà phê 3.000 đồng, trà 5.000 đồng.";
  const good = "Trà 5.000 won, cà phê 3 nghìn KRW.";
  assert.equal(reject?.(bad), true);
  assert.equal(priceMismatch(source, bad), true);
  assert.equal(reject?.(good), false);
  assert.equal(priceMismatch(source, good), false);
  for (const wrong of ["5.000 won", "3.000 won, 5.000", "3.000 won, 6.000 won", "", "3.000 đồng, 5.000 đồng — cảm ơn.", "3.000 won, 5,00 won", "3.000-5.000 đồng"]) {
    assert.equal(reject?.(wrong), true, wrong);
  }
  const repeated = check("만 원, 만 원, 이만 원");
  assert.equal(repeated?.("₩20,000, ₩10,000, ₩10,000"), false);
  assert.equal(repeated?.("₩20,000, ₩20,000, ₩10,000"), true);
  assert.equal(repeated?.("₩10,000, ₩20,000"), true);
});

test("compound prices are compared in full both ways", () => {
  for (const [ko, vi] of [
    ["백이십만 오천 원입니다.", "Là 1.205.000 won."], ["12만 5천 동", "một trăm hai mươi lăm nghìn đồng"],
    ["25만 동입니다.", "hai trăm năm mươi nghìn đồng"], ["500동 깎아 주세요.", "Giảm 500 đồng nhé."],
    ["14만 동이지.", "140.000 VND"], ["₩3만", "ba mươi nghìn won"],
    ["125,000동일 거예요.", "125.000 đồng"], ["5만 동이면 될까요?", "50.000 đồng"],
    ["1만 2천 5백 원", "mười hai nghìn năm trăm won"], ["만 원", "mười nghìn won"],
    ["커피 3 000원", "3nghìn won"], ["20달러", "20 đô la Mỹ"],
  ]) {
    const reverse = voicePriceCheck(vi, "vi", "ko");
    assert.equal(check(ko)?.(vi), false, ko);
    assert.equal(reverse?.(ko), false, vi);
    assert.equal(reverse?.("5천 원"), true, vi);
    assert.equal(priceMismatch(ko, vi), false, ko);
  }
  assert.equal(priceMismatch("만 원", "Bớt mười nghìn nhé."), true);
});

test("mixed currencies remain paired with their own face value", () => {
  const source = "5만 동, 3천 원";
  assert.equal(check(source)?.("KRW 3000, VND 50000"), false);
  assert.equal(check(source)?.("KRW 50000, VND 3000"), true);
  assert.equal(priceMismatch(source, "KRW 50000, VND 3000"), true);
  assert.equal(check("500엔, 20 USD")?.("USD 20, JPY 500"), false);
  assert.equal(check("500엔, 20 USD")?.("EUR 20, JPY 500"), true);
});

test("addresses, unsupported amounts, ranges and partial UI facts stay unchecked", () => {
  for (const input of ["1203동에 가 주세요.", "101 동 입구", "101동 3층", "1동물", "1원칙", "이동", "사원", "5원부터 10원까지", "500원-1000원", "3~5천 원", "1.25만 원", "12,34원"]) {
    assert.equal(check(input), undefined, input);
    assert.equal(priceMismatch(input, "2 VND"), false, input);
  }
  for (const text of ["5천원부터 10천원까지", "101 동에 도착", "101동입니다.", "영원히", "2 đồng nghiệp", "đường hai Đồng Xuân"]) {
    assert.equal(check(text), undefined, text);
  }
  assert.equal(check("101동 입구, 가격은 5000원")?.("5.000 won"), false);
  assert.equal(voicePriceCheck("만 원", "ko", "en"), undefined);
  assert.equal(priceMismatch("500원, 600엔", "600 yen, 500 won"), false);
  assert.equal(priceMismatch("500원, 600원", "600 won"), false);
  assert.equal(priceMismatch("500원", "500 yesterday"), false);
});

test("spoken Vietnamese millions with decimals or a half compare by value", () => {
  const reject = check("150만 동입니다.");
  for (const vi of ["1,5 triệu đồng.", "1.5 triệu đồng.", "Một triệu rưỡi đồng.", "1 triệu rưởi đồng."]) {
    assert.equal(reject?.(vi), false, vi);
    const reverse = voicePriceCheck(vi, "vi", "ko");
    assert.equal(reverse?.("150만 동입니다."), false, vi);
    assert.equal(reverse?.("15만 동입니다."), true, vi);
  }
  assert.equal(check("15만 동")?.("một trăm rưỡi nghìn đồng"), false);
  assert.equal(check("115만 동")?.("1,15 triệu đồng"), false);
  assert.equal(reject?.("1,05 triệu đồng"), true);
  assert.equal(reject?.("1.500 triệu đồng"), true);
});

test("a stated zero is not an omitted one", () => {
  const reject = check("100만 동");
  for (const vi of ["0,0 triệu đồng", "0 triệu đồng", "không trăm nghìn đồng"]) {
    assert.equal(reject?.(vi), true, vi);
    assert.equal(voicePriceCheck(vi, "vi", "ko")?.("100만 동"), true, vi);
  }
  assert.equal(check("만 원")?.("10.000 won"), false);
  assert.equal(check("10만 동")?.("trăm nghìn đồng"), false);
});
