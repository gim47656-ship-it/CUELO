import { describe, expect, test } from "bun:test";
import { parseInterimNotesMode, parseToolRunsDefault } from "./transcript-display";

describe("transcript display options", () => {
  test("tool runs default parses known values and falls back to collapsed", () => {
    expect(parseToolRunsDefault("open")).toBe("open");
    expect(parseToolRunsDefault("collapsed")).toBe("collapsed");
    expect(parseToolRunsDefault(null)).toBe("collapsed");
    expect(parseToolRunsDefault("OPEN")).toBe("collapsed");
  });

  test("interim notes parses known values and falls back to fold", () => {
    expect(parseInterimNotesMode("show")).toBe("show");
    expect(parseInterimNotesMode("fold")).toBe("fold");
    expect(parseInterimNotesMode(undefined)).toBe("fold");
    expect(parseInterimNotesMode("")).toBe("fold");
  });
});
