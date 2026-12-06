import { describe, expect, test } from "bun:test";
import { DEFAULT_BODY_DENSITY, parseBodyDensity } from "./body-density";

describe("parseBodyDensity", () => {
  test("accepts the two sizes", () => {
    expect(parseBodyDensity("14")).toBe("14");
    expect(parseBodyDensity("16")).toBe("16");
  });
  test("unknown values mean 16", () => {
    for (const raw of [null, undefined, "", "13", "14px", "abc", " 14"]) expect(parseBodyDensity(raw)).toBe("16");
    expect(DEFAULT_BODY_DENSITY).toBe("16");
  });
});
