import assert from "node:assert/strict";
import test from "node:test";
import { meaningCheck } from "./meaning";

test("asking for no chili is a mild request, asking for chili is not", () => {
  const reject = meaningCheck("맵지 않게 해 주세요", "ko", "vi");
  for (const vi of ["Đừng cho ớt nhé.", "Không cho cay nhé.", "Đừng bỏ ớt."]) assert.equal(reject?.(vi), false, vi);
  for (const vi of ["Cho ớt nhé.", "Không, cho cay nhé.", "Đừng cho ớt chuông."]) assert.equal(reject?.(vi), true, vi);
});

test("a plain not-spicy request rejects not-too-spicy and added heat", () => {
  const reject = meaningCheck("맵지 않게 해주세요", "ko", "vi");
  for (const vi of ["Không quá cay nhé.", "Đừng cho ớt nhưng làm cay.", "Không cho ớt, thêm ớt."]) assert.equal(reject?.(vi), true, vi);
  for (const vi of ["Đừng cho ớt nhé.", "Đừng làm cay."]) assert.equal(reject?.(vi), false, vi);
  assert.equal(meaningCheck("너무 맵지 않게 해주세요", "ko", "vi")?.("Không quá cay nhé."), false);
});
