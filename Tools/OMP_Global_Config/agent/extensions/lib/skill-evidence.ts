/** The requiredSkills field retained on historical dispatch records and their rework attempts. */
export interface DispatchRequiredSkills {
  state: "selected" | "none" | "ambiguous" | "unavailable";
  reason: string | null;
  sets: string[];
  modifiers: string[];
  skills: string[];
  excluded: { skill: string; reason: string }[];
}
