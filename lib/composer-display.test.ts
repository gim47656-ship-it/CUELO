import { describe, expect, test } from "bun:test";
import { composerStatusParts, parseComposerDisplayLevel } from "./composer-display";

describe("parseComposerDisplayLevel", () => {
  test("keeps the three known levels", () => {
    expect(parseComposerDisplayLevel("simple")).toBe("simple");
    expect(parseComposerDisplayLevel("normal")).toBe("normal");
    expect(parseComposerDisplayLevel("detailed")).toBe("detailed");
  });

  test("falls back to normal for missing or unknown values", () => {
    for (const raw of [null, undefined, "", "Simple", "verbose", "1", " normal"]) {
      expect(parseComposerDisplayLevel(raw)).toBe("normal");
    }
  });
});

describe("composerStatusParts", () => {
  test("simple shows nothing beyond the todo summary", () => {
    expect(Object.values(composerStatusParts("simple")).some(Boolean)).toBe(false);
  });

  test("normal adds context and the model chip only", () => {
    expect(composerStatusParts("normal")).toEqual({ context: true, modelChip: true, metrics: false, presetChip: false, fastChip: false });
  });

  test("detailed shows everything", () => {
    expect(Object.values(composerStatusParts("detailed")).every(Boolean)).toBe(true);
  });
});
