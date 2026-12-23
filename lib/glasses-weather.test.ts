import { afterEach, expect, test } from "bun:test";
import { readWeather } from "./glasses-weather";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const answer = (body: unknown, status = 200) => {
  globalThis.fetch = (async () => Response.json(body, { status })) as unknown as typeof fetch;
};
const signal = new AbortController().signal;
const forecast = {
  current: { time: "2026-12-23T22:15", temperature_2m: 4.7, apparent_temperature: 2.1, weather_code: 2, precipitation: 0 },
  daily: { time: ["2026-12-23", "2026-12-24"], weather_code: [3, 61], temperature_2m_min: [1, -2], temperature_2m_max: [8, 4], precipitation_probability_max: [6, null], precipitation_sum: [0, 3.2] },
  hourly: { time: ["2026-12-23T22:00", "2026-12-23T23:00", "2026-12-24T00:00", "2026-12-24T01:00"], temperature_2m: [4, 3, 2, 1], precipitation_probability: [0, 0, 10, 80], weather_code: [2, 2, 3, 61] },
};

test("each day carries its weekday, and a missing probability is not reported as zero", async () => {
  answer(forecast);
  const text = await readWeather(37.57, 126.98, signal);
  expect(text).toContain("2026-12-23(수): 흐림, 1~8도, 강수확률 6%");
  expect(text).toContain("2026-12-24(목): 비, -2~4도, 강수확률 모름, 강수량 3.2mm");
  expect(text).toContain("12-24 01:00 비 1도 강수확률 80%");
  expect(text).not.toContain("12-23 23:00");
});

test("an outage, a changed answer or missing coordinates is a failure, not a forecast", async () => {
  answer({ reason: "busy" }, 503);
  await expect(readWeather(37.57, 126.98, signal)).rejects.toThrow("503");
  for (const broken of [
    { daily: { time: ["2026-12-23"] } },
    { current: {} },
    { current: { ...forecast.current, weather_code: null } },
    { current: { ...forecast.current, weather_code: 999 } },
    { current: { ...forecast.current, time: "2026-12-23T99:77" } },
    { current: { ...forecast.current, time: "2026-02-31T10:00" } },
    { daily: { ...forecast.daily, precipitation_probability_max: [150, null] } },
    { daily: { ...forecast.daily, weather_code: [3] } },
    { hourly: { ...forecast.hourly, temperature_2m: [] } },
  ]) {
    answer({ ...forecast, ...broken });
    await expect(readWeather(37.57, 126.98, signal)).rejects.toThrow("without a forecast");
  }
  answer(forecast);
  for (const missing of [undefined, null, "", Number.NaN]) await expect(readWeather(missing, 126.98, signal)).rejects.toThrow("latitude");
});
