import type { TranslationParams } from "@/lib/i18n/types";
import type { ResourceLoadState } from "@/lib/hanse-resource-client";

export type PanelState<T> =
  | { status: "idle"; data: null; error: null }
  | ResourceLoadState<T>;

export interface Pace {
  burnOnly: boolean;
  unit: "하루" | "시간";
  partial: boolean;
  burn: number;
  pacePct?: number;
  deltaPct?: number;
  nominal?: number;
}

export type CredentialActionKind = "toggle" | "reset";

export interface CredentialFeedback {
  tone: "status" | "error";
  message: string;
}

export type Translate = (key: string, params?: TranslationParams) => string;
