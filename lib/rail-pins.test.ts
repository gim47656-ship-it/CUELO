import { describe, expect, test } from "bun:test";
import { DEFAULT_RAIL_PINS, OPTIONAL_RAIL_PLACES, parseRailPins, toggleRailPin } from "./rail-pins";

describe("parseRailPins", () => {
  test("default pins every optional place", () => {
    for (const raw of [null, "", "not json", "[]", '"x"', "null"]) {
      expect(parseRailPins(raw)).toEqual(DEFAULT_RAIL_PINS);
    }
    expect(OPTIONAL_RAIL_PLACES.every((place) => DEFAULT_RAIL_PINS[place])).toBe(true);
  });

  test("reads stored booleans; a missing place stays pinned", () => {
    expect(parseRailPins('{"translator":false}')).toEqual({ priority: true, translator: false, upkeep: true });
  });

  test("ignores unknown ids and non-boolean values", () => {
    expect(parseRailPins('{"settings":false,"projects":false,"bogus":false,"upkeep":"no","priority":false}'))
      .toEqual({ priority: false, translator: true, upkeep: true });
  });
});

describe("toggleRailPin", () => {
  test("flips one place without touching others or the input", () => {
    const off = toggleRailPin(DEFAULT_RAIL_PINS, "upkeep");
    expect(off).toEqual({ priority: true, translator: true, upkeep: false });
    expect(toggleRailPin(off, "upkeep")).toEqual(DEFAULT_RAIL_PINS);
    expect(DEFAULT_RAIL_PINS.upkeep).toBe(true);
  });
});
