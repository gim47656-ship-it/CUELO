const MODEL = "models/gemini-4-live-translate";
export const GEMINI_LIVE_SOCKET = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
export const GEMINI_INPUT_RATE = 16_000;
export const GEMINI_OUTPUT_RATE = 24_000;

export function geminiSetup(target: string, instruction?: string) {
  return {
    model: MODEL,
    ...(instruction ? { systemInstruction: { parts: [{ text: instruction }] } } : {}),
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    generationConfig: {
      responseModalities: ["AUDIO"],
      translationConfig: { targetLanguageCode: target === "zh" ? "zh-Hans" : target === "zh-tw" ? "zh-Hant" : target, echoTargetLanguage: false },
    },
  };
}

export function geminiLanguage(code: string): string {
  const [base] = code.toLowerCase().split("-");
  return base === "cmn" ? "zh" : base;
}

export function isGeminiToken(value: unknown): value is string {
  return typeof value === "string" && /^auth_tokens\/[^\s/]+$/.test(value);
}
