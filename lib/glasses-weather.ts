/**
 * 안경 비서의 날씨 조회. 웹 검색보다 몇 초 빠르다. Open-Meteo(열쇠 없음, 비상업 무료, CC BY 4.0)에
 * 좌표만 보낸다.
 */
const ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const TIMEOUT_MS = 6000;

/** The WMO codes Open-Meteo documents; an unlisted one is not guessed. */
const SKY = new Map([
  ...[[0, "맑음"], [3, "흐림"]] as const,
  ...[1, 2].map((code) => [code, "구름 조금"] as const),
  ...[45, 48].map((code) => [code, "안개"] as const),
  ...[51, 53, 55, 56, 57].map((code) => [code, "이슬비"] as const),
  ...[61, 63, 65].map((code) => [code, "비"] as const),
  ...[66, 67].map((code) => [code, "어는 비"] as const),
  ...[71, 73, 75, 77].map((code) => [code, "눈"] as const),
  ...[80, 81, 82].map((code) => [code, "소나기"] as const),
  ...[85, 86].map((code) => [code, "소낙눈"] as const),
  ...[95, 96, 99].map((code) => [code, "뇌우"] as const),
]);

type Values = Record<string, unknown>;
const unusable = () => new Error("Weather service answered without a forecast");
function sky(code: unknown): string {
  const word = SKY.get(code as number);
  if (!word) throw unusable();
  return word;
}
/** A number the service really sent, within what is possible; anything else must not turn into a forecast. */
function num(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !(value >= min && value <= max)) throw unusable();
  return value;
}
const degrees = (value: unknown) => num(value, -100, 70);
const rainfall = (value: unknown) => num(value, 0, 3000);
function list(values: Values | undefined, key: string): unknown[] {
  const found = values?.[key];
  if (!Array.isArray(found) || found.length === 0) throw unusable();
  return found;
}
/** A date or a local minute that exists on the calendar and the clock. */
function when(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/.test(value)) throw unusable();
  const at = new Date(value.includes("T") ? `${value}Z` : value);
  if (Number.isNaN(at.getTime()) || !at.toISOString().startsWith(value)) throw unusable();
  return value.replace("T", " ");
}
/** The service leaves a probability empty where it has none. */
const chance = (value: unknown) => value === null || value === undefined ? "강수확률 모름" : `강수확률 ${num(value, 0, 100)}%`;
const weekday = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("ko-KR", { weekday: "short", timeZone: "UTC" });

const DAILY = ["weather_code", "temperature_2m_min", "temperature_2m_max", "precipitation_probability_max", "precipitation_sum"];
const HOURLY = ["temperature_2m", "precipitation_probability", "weather_code"];

/** Now, the next 36 hours in 3-hour steps and five days, in words the voice can use. Times are local to the place. */
export async function readWeather(latitude: unknown, longitude: unknown, signal: AbortSignal): Promise<string> {
  if (typeof latitude !== "number" || typeof longitude !== "number" || !(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) {
    throw new Error("latitude and longitude are required");
  }
  const query = new URLSearchParams({
    latitude: latitude.toFixed(2), longitude: longitude.toFixed(2), timezone: "auto", forecast_days: "5", forecast_hours: "36",
    current: "temperature_2m,apparent_temperature,weather_code,precipitation", daily: DAILY.join(), hourly: HOURLY.join(),
  });
  const response = await fetch(`${ENDPOINT}?${query}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
  if (!response.ok) throw new Error(`Weather service answered HTTP ${response.status}`);
  const { current, daily, hourly } = await response.json() as { current?: Values; daily?: Values; hourly?: Values };
  const [code, low, high, rain, amount] = DAILY.map((key) => list(daily, key));
  const days = list(daily, "time").map((value, i) => {
    const day = when(value);
    return `${day}(${weekday(day)}): ${sky(code[i])}, ${degrees(low[i])}~${degrees(high[i])}도, ${chance(rain[i])}, 강수량 ${rainfall(amount[i])}mm`;
  });
  const [warmth, odds, codes] = HOURLY.map((key) => list(hourly, key));
  const hours = list(hourly, "time").flatMap((value, i) => i % 3 ? [] :
    [`${when(value).slice(5)} ${sky(codes[i])} ${degrees(warmth[i])}도 ${chance(odds[i])}`]);
  return `지금(${when(current?.time)}): ${sky(current?.weather_code)}, ${degrees(current?.temperature_2m)}도, 체감 ${degrees(current?.apparent_temperature)}도, 강수 ${rainfall(current?.precipitation)}mm\n날짜별\n${days.join("\n")}\n시간별\n${hours.join("\n")}`;
}
