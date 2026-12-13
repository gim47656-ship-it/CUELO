import assert from "node:assert/strict";
import test from "node:test";

import { splitNumberSpans, hasNumericMismatch } from "./translator-numbers";

const numbers = (text: string) => splitNumberSpans(text).filter((span) => span.number).map((span) => span.text);

test("a number is marked together with the unit or currency attached to it", () => {
  assert.deepEqual(numbers("합계 125,000동입니다. 전화는 010-0000-0000예요."), ["125,000동", "010-0000-0000"]);
  assert.deepEqual(numbers("택시 요금은 45만 동이고 87.5위안은 따로예요."), ["45만 동", "87.5위안"]);
  assert.deepEqual(numbers("Cho em 50k nhé, còn cái kia 50 nghìn đồng."), ["50k", "50 nghìn đồng"]);
  assert.deepEqual(numbers("체크인은 오후 2시부터, 조식은 2층이에요."), ["2시", "2층"]);
  assert.deepEqual(numbers("합계 12만 5천 동이고 망고 2 kg 주세요."), ["12만 5천 동", "2 kg"]);
  assert.deepEqual(numbers("Total $47.50, or 125₫, 50€ and ₩3000."), ["$47.50", "125₫", "50€", "₩3000"]);
});

test("text without digits stays whole and every character survives the split", () => {
  assert.deepEqual(splitNumberSpans("năm mươi nghìn đồng"), [{ text: "năm mươi nghìn đồng", number: false }]);
  const text = "약 8%, 1,200개를 11월 25일까지. 전화는 010 0000 0000.";
  assert.equal(splitNumberSpans(text).map((span) => span.text).join(""), text);
  assert.deepEqual(numbers(text), ["8%", "1,200개", "11월", "25일", "010", "0000", "0000"]);
});

test("digit value mismatches are flagged without treating formatting as a change", () => {
  assert.equal(hasNumericMismatch("500엔", "5000円"), true);
  assert.equal(hasNumericMismatch("500", "5000"), true);
  assert.equal(hasNumericMismatch("1,000", "1000"), false);
  assert.equal(hasNumericMismatch("３", "3"), false);
  assert.equal(hasNumericMismatch("1,000원", "1000ウォン"), false);
  assert.equal(hasNumericMismatch("３개", "3つ"), false);
  assert.equal(hasNumericMismatch("두 개", "2つ"), false);
  assert.equal(hasNumericMismatch("500원, 2개", "2つ、500ウォン"), false);
  assert.equal(hasNumericMismatch("2개, 500원", "3つ、5000ウォン"), true);
  assert.equal(hasNumericMismatch("2026-11-16", "2026/11/16"), false);
});

test("ambiguous separators, word-only values and scaled digits are left to the model", () => {
  assert.equal(hasNumericMismatch("5만 원", "50000ウォン"), false);
  assert.equal(hasNumericMismatch("50 nghìn đồng", "50000동"), false);
  assert.equal(hasNumericMismatch("1.000원", "1000ウォン"), false);
  assert.equal(hasNumericMismatch("1,50유로", "1.50 euros"), false);
  assert.equal(hasNumericMismatch("오백 엔", "五百円"), false);
  assert.equal(hasNumericMismatch("3.50유로", "3.50 euros"), false);
  assert.equal(hasNumericMismatch("2명, 7시", "二人、7時"), false);
  assert.equal(hasNumericMismatch("11월 25일", "November 25"), false);
  assert.equal(hasNumericMismatch("오후 2시", "14h"), false);
  assert.equal(hasNumericMismatch("5 พัน", "5000"), false);
  assert.equal(hasNumericMismatch("1.15달러", "11.50 dollars"), true);
  assert.equal(hasNumericMismatch("19.99달러", "19.99 dollars"), false);
  assert.equal(hasNumericMismatch("15시에 만나요", "Let's meet at 3pm."), false);
  assert.equal(hasNumericMismatch("2 people on March 5", "3월 5일에 두 명"), false);
  assert.equal(hasNumericMismatch("two apples and 3 oranges", "2 apples and three oranges"), false);
  assert.equal(hasNumericMismatch("2 hundred", "200"), false);
  assert.equal(hasNumericMismatch("1조", "1,000,000,000,000"), false);
});

test("mixed written counts, currency scales and ranges remain model-only", () => {
  for (const [original, translated] of [
    ["大人2人、子供1人", "어른 2명, 아이 한 명"],
    ["1個と10個", "한 개와 10개"],
    ["¥5万", "¥50,000"], ["₩3만", "₩30,000"],
    ["3-5", "3 - 5"], ["010-1234-5678", "010 1234 5678"],
    ["2026-04-12", "2026 04 12"], ["500원-1000원", "500ウォン〜1000ウォン"],
  ]) assert.equal(hasNumericMismatch(original, translated), false);
});

test("explicit currency swaps keep the amount; exchange rates and ambiguous symbols are not inferred", () => {
  for (const [a, b] of [
    ["50,000원", "50,000 yen"], ["가격은 500원입니다.", "500円です。"],
    ["KRW 500", "500 đồng"], ["500엔", "500 VND"], ["₩500", "500 JPY"],
    ["500円", "5000 yen"], ["2개, 500원", "500 yen, 2 pieces"],
    ["500원, 600엔", "500 yen, 600 won"],
  ]) assert.equal(hasNumericMismatch(a, b), true, `${a} → ${b}`);
  for (const [a, b] of [
    ["500円", "500엔"], ["500 yen", "JPY 500"], ["50,000원", "35 dollars"],
    ["¥500", "500원"], ["500元", "¥500"], ["$500", "500 euros"],
    ["500원, 600엔", "600 yen, 500 won"], ["500원", "500 yesterday"],
  ]) assert.equal(hasNumericMismatch(a, b), false, `${a} → ${b}`);
});

test("a compatible currency name disambiguates the amount but not unrelated or partial prices", () => {
  for (const [a, b] of [
    ["$5", "50 dollars"], ["$5.99", "59.99 USD"], ["¥500", "5000円"], ["¥500", "5000엔"],
    ["2개 $5", "50 dollars, 2 pieces"], ["¥500, ¥600", "600 yen, 5000 yen"],
    ["Just a minute, that is 50 dollars", "잠시만요, 500달러입니다"],
    ["an hour and 30 minutes, 50 dollars", "90 minutes, 500 dollars"],
  ]) {
    assert.equal(hasNumericMismatch(a, b), true, `${a} → ${b}`);
    assert.equal(hasNumericMismatch(b, a), true, `${b} → ${a}`);
  }
  for (const [a, b] of [
    ["$5", "5 dollars"], ["¥500", "500円"], ["¥500", "500원"], ["$50", "50 euros"],
    ["¥50", "5000元"], ["$5", "50 euros"], ["¥500, 500원", "5000엔, 500원"],
    ["$5, 2개", "50 dollars"], ["2개 500원", "3個 五百円"], ["$5, $6", "50 dollars"],
    ["an hour and 30 minutes, 50 dollars", "90 minutes, 50 dollars"],
    ["one minute, 2개 500원", "3個 五百円"], ["$5", "five dollars"],
  ]) {
    assert.equal(hasNumericMismatch(a, b), false, `${a} → ${b}`);
    assert.equal(hasNumericMismatch(b, a), false, `${b} → ${a}`);
  }
});

test("distance, mass, duration and percentage facts compare canonical values in any order", () => {
  for (const [a, b] of [
    ["5 km", "5 m"], ["15분", "15 hours"], ["5 km", "50 km"],
    ["5킬로미터예요", "5 meters"], ["2킬로그램", "200 grams"],
    ["15분만 기다리세요", "50 phút"], ["15分", "15 seconds"], ["5시간", "5分"],
    ["5 km, 15분", "15 minutes, 5 m"], ["10%", "15 percent"],
    ["500원이요.", "5000 KRW."], ["1시간 30분", "90 seconds"], ["90 seconds", "1시간 30분"],
    ["2시간 30분", "2 minutes and 30 seconds"], ["2 hours and 30 minutes", "2시간 50분"],
    ["1시간 30분", "1 hour and 30 seconds"], ["1 hour, 30 minutes", "90 seconds"],
    ["1 kg and 500 g", "1kg 50g"], ["2 km 30 m", "2 km, 30 cm"],
    ["2 km và 300 mét", "2 km and 500 meters"], ["2 giờ và 30 phút", "2 hours and 50 minutes"],
    ["2 km과 300 m", "2 km and 500 meters"], ["2 kmと300 m", "2 km and 500 meters"],
    ["The bags weigh 1 kg and 500 g respectively.", "The bags weigh 1000 g and 50 g respectively."],
    ["Waits: 1 hour and 30 minutes respectively. Fee: 500 KRW.", "Waits: 60 minutes and 30 minutes respectively. Fee: 5000 KRW."],
    ["2 kg, 2 kg", "2 kg, 3 kg"], ["5メートル", "5 cm"],
    ["5kg,2kg", "2kg,6kg"], ["50원짜리", "50 yen"],
    ["2 kg", "3,000 g"], ["5 km", "1,000 m"],
    ["이동 요금은 15,000엔입니다", "移動料金は1,500円です"],
    ["이동 시간은 15분입니다", "15 hours"], ["회사원 식사 시간은 15분입니다", "15 hours"],
    ["One moment, that's 50 dollars", "잠시만요, 500달러입니다"],
    ["1 kg, 2 kg", "1,000 g, 3,000 g"],
    ["한동안 15분", "30 minutes"], ["1 kg, 1 kg, 2 kg", "1,000 g, 2,000 g, 2,000 g"],
    ["1,000 g, 1000 g", "1 g, 1 g"], ["1 g, 1 g", "1000 g, 1,000 g"],
    ["이 시간대 요금은 15,000엔입니다", "この時間帯の料金は1,500円です"],
    ["이 시간대에는 15분 걸립니다", "15 hours"], ["두 시간표 모두 15분", "15 hours"],
  ]) assert.equal(hasNumericMismatch(a, b), true, `${a} → ${b}`);
  for (const [a, b] of [
    ["2시간 30분", "1 hour 90 minutes"], ["1kg 500g", "1.2kg 300g"],
    ["1시간 30분", "90 minutes"], ["1,500%", "1.5 percent"], ["500원이요.", "500 KRW."],
    ["1 hour and 30 minutes", "90 minutes"], ["2시간 30분", "2 hours, 30 minutes"],
    ["2 km và 300 mét", "2 km and 300 meters"], ["1 kg and 500 g respectively", "1000 g and 500 g respectively"],
    ["1 kg, 2 kg", "2,000 g, 1,000 g"], ["1 kg, 2 kg", "2,000 kg, 1,000 g"],
    ["an hour and 30 minutes", "90 minutes"], ["60 km per hour", "1 km per minute"],
    ["오분 30초", "330 seconds"],
    ["한 시간하고 30분", "90 minutes"], ["한 시간이랑 30분", "90 minutes"],
    ["1,000 g, 1000 g", "1000 g, 1 g"], ["1 g, 1000 g", "1000 g, 1,000 g"],
    ["2kg", "2,000g"], ["1시간", "60 minutes"], ["1.5 hours", "90분"],
    ["1時間", "3600초"], ["1.15km", "1150 m"], ["5 mét", "500 cm"],
    ["10퍼센트", "10%"], ["5 km, 2 kg", "2000 grams, 5000 m"],
    ["1시간 30분", "90 minutes"], ["1시간 반", "90 minutes"], ["1時間半", "90分"],
    ["2 kg, 2 kg", "4 kg"], ["2 kg", "2 km"],
  ]) assert.equal(hasNumericMismatch(a, b), false, `${a} → ${b}`);
});

test("unknowns, partial facts, clocks, ranges and unit-like prefixes stay unverified", () => {
  for (const [a, b] of [
    ["15:30", "15 hours"], ["오후 3시 15분", "30 minutes"], ["15 giờ", "15 minutes"],
    ["15분", "15 people"], ["2개월", "3개"], ["2분기", "3 minutes"], ["1동물", "2 VND"],
    ["5 miles", "5 km"], ["2 guests", "20 g"], ["10 minutes", "20 minimum"],
    ["5 km/h", "10 km"], ["5 km - 10 km", "6 km - 12 km"],
    ["5 km to 10 km", "5 km to 15 km"], ["5원부터 10원까지", "5원부터 20원까지"],
    ["1,500 km", "1.5 km"], ["5G", "6G"], ["15M", "15 km"],
    ["1 hour and thirty minutes", "90 minutes"], ["한 시간 20분", "80 minutes"],
    ["2개 500원", "3個 五百円"], ["2 kg and one kg", "two kg and 1 kg"],
    ["3 kg 2 apples", "4 kg 2 apples"], ["5 kg", "5 kilograms and 3 grams"],
  ]) assert.equal(hasNumericMismatch(a, b), false, `${a} → ${b}`);
});
