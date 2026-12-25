/**
 * Company mode settings shared by the server and the settings UI. No Node imports: the composer and
 * the settings dialog load this module in the browser. The masking itself is server-only
 * (`lib/harness-contracts/company-mask.ts`).
 */

export const MAX_COMPANY_WORDS = 100;
export const MAX_COMPANY_WORD_LENGTH = 60;

export interface CompanyModeSettings {
  enabled: boolean;
  /** Company and customer names to hide, one entry per name. */
  words: string[];
}

export type CompanyModePatch = Partial<CompanyModeSettings>;

/** An image as the composer sends it: base64 without a data URL prefix. */
export interface CompanyImage {
  data: string;
  mimeType: string;
}

export interface CompanyImageResult extends CompanyImage {
  /** How many places were painted over. */
  masked: number;
  /** The image may still show company details, so the user should look at it before sending. */
  review: boolean;
}

/** Trimmed, unique words in the order they were typed. One-letter words would hide ordinary text. */
export function normalizeCompanyWords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const words = value.flatMap((word) => typeof word === "string" ? [word.trim()] : [])
    .filter((word) => word.length >= 2 && word.length <= MAX_COMPANY_WORD_LENGTH);
  return [...new Set(words)].slice(0, MAX_COMPANY_WORDS);
}

export function normalizeCompanyMode(value: unknown): CompanyModeSettings {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return { enabled: record.enabled === true, words: normalizeCompanyWords(record.words) };
}

/** A `PATCH /api/company-mode` body, or the reason it is rejected. */
export function parseCompanyModePatch(value: unknown): { ok: true; patch: CompanyModePatch } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "Settings must be a JSON object" };
  const patch: CompanyModePatch = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === "enabled") {
      if (typeof field !== "boolean") return { ok: false, error: "enabled must be true or false" };
      patch.enabled = field;
    } else if (key === "words") {
      if (!Array.isArray(field) || field.some((word) => typeof word !== "string")) return { ok: false, error: "words must be a list of text" };
      if (field.length > MAX_COMPANY_WORDS) return { ok: false, error: `words accepts up to ${MAX_COMPANY_WORDS} entries` };
      const bad = field.find((word: string) => word.trim() && (word.trim().length < 2 || word.trim().length > MAX_COMPANY_WORD_LENGTH));
      if (bad !== undefined) return { ok: false, error: `Each word must be 2 to ${MAX_COMPANY_WORD_LENGTH} characters long` };
      patch.words = normalizeCompanyWords(field);
    } else {
      return { ok: false, error: `Unknown setting: ${key}` };
    }
  }
  return { ok: true, patch };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || !payload) throw new Error(typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`);
  return payload;
}

export async function fetchCompanyMode(init: { signal?: AbortSignal } = {}): Promise<CompanyModeSettings> {
  return normalizeCompanyMode(await readJson(await fetch("/api/company-mode", { cache: "no-store", signal: init.signal })));
}

export async function saveCompanyMode(patch: CompanyModePatch): Promise<CompanyModeSettings> {
  return normalizeCompanyMode(await readJson(await fetch("/api/company-mode", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  })));
}

/** The copy of an image that may be sent, made on this server. Call it only while company mode is on. */
export async function maskCompanyImage(image: CompanyImage, init: { signal?: AbortSignal } = {}): Promise<CompanyImageResult> {
  const result = await readJson(await fetch("/api/company-mode/image", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: image.data, mimeType: image.mimeType }),
    signal: init.signal,
  }));
  if (typeof result.data !== "string" || typeof result.mimeType !== "string") throw new Error("Malformed response");
  return {
    data: result.data,
    mimeType: result.mimeType,
    masked: typeof result.masked === "number" ? result.masked : 0,
    review: result.review === true,
  };
}
