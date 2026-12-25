import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { normalizeCompanyMode, type CompanyModePatch, type CompanyModeSettings } from "./company-mode";
import { clearImage, COMPANY_MODE_FILE, imageCleared, maskImage } from "./harness-contracts/company-mask";

function readFile(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path.join(getAgentDir(), COMPANY_MODE_FILE), "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export const readCompanyMode = (): CompanyModeSettings => normalizeCompanyMode(readFile());

/** Saves the change. `salt` keeps placeholders stable on this PC and never leaves the file. */
export function writeCompanyMode(patch: CompanyModePatch): CompanyModeSettings {
  const saved = readFile();
  const next = { ...normalizeCompanyMode(saved), ...patch };
  const salt = typeof saved.salt === "string" ? saved.salt : randomBytes(16).toString("hex");
  mkdirSync(getAgentDir(), { recursive: true });
  writePrivateFileAtomicSync(path.join(getAgentDir(), COMPANY_MODE_FILE), `${JSON.stringify({ ...next, salt }, null, 2)}\n`);
  return next;
}

/**
 * The images a message may carry. The composer already swapped in masked copies; anything else is
 * masked here. An image that cannot be checked stops the message once, and sending again is consent.
 */
export async function prepareCompanyImages<T extends { data: string; mimeType: string }>(images: readonly T[]): Promise<T[]> {
  const ready: T[] = [];
  let unchecked = false;
  for (const image of images) {
    if (imageCleared(image.data)) {
      ready.push(image);
      continue;
    }
    const { data, mimeType, failed } = await maskImage(image);
    clearImage(data);
    unchecked ||= failed === true;
    ready.push({ ...image, data, mimeType });
  }
  if (unchecked) throw new Error("회사 모드: 그림에서 회사 정보를 확인하지 못했습니다. 확인한 뒤 다시 보내면 그대로 전송됩니다.");
  return ready;
}
