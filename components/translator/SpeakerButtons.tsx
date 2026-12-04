import { ActionButton } from "@seed-design/react";
import type { GeminiSpeaker } from "@/lib/interpreter-gemini/direction";
import type { TranslatorLanguage } from "@/lib/translator-languages";

/** Me/Them switch for the fast (Gemini) slot. Shown only while that call is live. */
export function SpeakerButtons({ visible, mine, theirs, speaker, label, sideLabel, onSelect }: {
  visible: boolean;
  mine: TranslatorLanguage;
  theirs: TranslatorLanguage;
  speaker: GeminiSpeaker;
  label: string;
  sideLabel: (side: GeminiSpeaker) => string;
  onSelect: (side: GeminiSpeaker) => void;
}) {
  if (!visible) return null;
  return (
    <div className="flex justify-center gap-2" role="group" aria-label={label}>
      {(["me", "them"] as const).map((side) => {
        const language = side === "me" ? mine : theirs;
        const selected = speaker === side;
        return (
          <ActionButton key={side} type="button" size="large" variant={selected ? "neutralSolid" : "neutralWeak"}
            aria-pressed={selected} data-speaker={side} onClick={() => onSelect(side)}>
            {sideLabel(side)}: <span lang={language.tag}>{language.nativeName}</span>
          </ActionButton>
        );
      })}
    </div>
  );
}
