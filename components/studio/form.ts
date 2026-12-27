import type { StudioAction, StudioFrame } from "@/native/studio/bridge";
import type { useI18n } from "@/hooks/useI18n";
import { createActivityThrottle } from "@/lib/ask-form/activity-throttle";
import { firstErrorIndex, formDataFromState, formErrors, getOwn, initialFieldState, spansText, type AskFieldState } from "@/lib/ask-form/answers";
import { formatAskFormActivity, type AskFormData, type AskFormModel, type FormField, type FormSpan } from "@/lib/ask-form/types";

type Fields = NonNullable<NonNullable<StudioFrame["question"]>["ask"]>["questions"];
type Rows = Extract<StudioAction, { type: "answer" }>["answers"];
type Translate = ReturnType<typeof useI18n>["t"];

const textTypes = new Set(["text", "textarea", "search", "email", "url", "tel", "number"]);

export function safeString(value: unknown): value is string {
  // A lone UTF-16 surrogate is valid JS but cannot be parsed as a Rust String.
  return typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value);
}

// Styled prose, images, interactive cards and unsupported input types stay
// together in the original review surface. Never project part of a form.
function plain(spans: FormSpan[]) {
  if (!Array.isArray(spans) || spans.some(span => !span || span.style || !safeString(span.text))) return null;
  return spansText(spans);
}

function fieldRow(field: FormField, index: number, captions: string[]): Fields[number] | null {
  const label = plain(field.label);
  if (label === null || typeof field.required !== "boolean") return null;
  const question = label || captions.pop() || field.name;
  const common = { id: `field-${index}`, question, header: captions.join("\n") || undefined, required: field.required };
  if (field.kind === "choice" && (!Array.isArray(field.options) || typeof field.multi !== "boolean"
    || typeof field.other !== "boolean" || typeof field.select !== "boolean")) return null;
  const initial = initialFieldState(field);
  if (field.kind === "text" && initial.kind === "text") {
    if (!textTypes.has(field.type) || !safeString(initial.text) || !safeString(field.placeholder)
      || typeof field.multiline !== "boolean") return null;
    return { ...common, options: [], other: false, prefill: initial.text, placeholder: field.placeholder, multiline: field.multiline };
  }
  if (field.kind !== "choice" || initial.kind !== "choice" || !field.options.length || (!field.multi && initial.checked.length > 1)) return null;
  const options = [];
  for (const option of field.options) {
    const text = plain(option.label);
    if (!text?.trim() || typeof option.value !== "string" || typeof option.disabled !== "boolean" || typeof option.checked !== "boolean") return null;
    options.push({ label: text, disabled: option.disabled });
  }
  return { ...common, options, multi: field.multi, other: field.other, select: field.select, initial: initial.checked };
}

/** Map document order, not control names, onto native IDs. The original model
 * remains authoritative for hidden pairs, transmitted values and constraints. */
export function formFields(model: AskFormModel): Fields | null {
  if (model.cards?.length || !model.fields.length) return null;
  const rows: Fields = [];
  const names = new Set<string>();
  const captions: string[] = [];
  for (const section of model.sections) {
    const title = plain(section.title);
    if (title === null) return null;
    if (title) captions.push(title);
    for (const block of section.blocks) {
      if (block.kind === "text") {
        const text = plain(block.spans);
        if (text === null) return null;
        if (text) captions.push(text);
        continue;
      }
      if (block.kind !== "field" || block.index !== rows.length) return null;
      const field = model.fields[block.index];
      if (!field?.name || !safeString(field.name) || names.has(field.name)) return null;
      names.add(field.name);
      const row = fieldRow(field, block.index, captions);
      if (!row) return null;
      rows.push(row);
      captions.length = 0;
    }
  }
  return rows.length === model.fields.length && !captions.length ? rows : null;
}

/** Decode only ordinal selections from the currently displayed request.
 * The SDK serializer supplies option values in declaration order, omits
 * unchecked single boxes and disabled defaults, and retains hidden values. */
export function formResponse(model: AskFormModel, rows: Rows): AskFormData | null {
  if (!rows || rows.length !== model.fields.length) return null;
  const states: AskFieldState[] = [];
  for (const [index, field] of model.fields.entries()) {
    const { id, selected, custom } = rows[index];
    if (id !== `field-${index}`) return null;
    if (field.kind === "text") {
      if (selected.length || typeof custom !== "string") return null;
      states.push({ kind: "text", text: custom });
      continue;
    }
    const other = custom ?? "";
    if ((!field.other && other) || (!field.multi && selected.length + Number(!!other.trim()) > 1)) return null;
    if (new Set(selected).size !== selected.length) return null;
    for (const i of selected) {
      const option = field.options[i];
      if (!option || (option.disabled && !option.checked)) return null;
    }
    states.push({ kind: "choice", checked: selected, otherOn: !!other.trim(), other });
  }
  return formDataFromState(model, states);
}

export function formProblem(model: AskFormModel, fields: Fields, data: AskFormData, t: Translate) {
  const errors = formErrors(model, data);
  const index = firstErrorIndex(model, errors);
  if (index < 0) return;
  const error = getOwn(errors, model.fields[index].name);
  if (!error) return t("chat.formInvalid");
  const message = t(`chat.formError.${error.code}`, "value" in error ? { value: error.value } : "pattern" in error ? { pattern: error.pattern } : undefined);
  return `${fields[index].question}: ${message}`;
}

/** Same ordered extension_ui_input payload as AskForm. Only the latest edit
 * in the trailing interval is serialized; a closed card drops its timer. */
export function formActivity(report: (payload: string) => void) {
  const editor = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join("");
  let seq = 0;
  let latest: AskFormData;
  const throttle = createActivityThrottle(() => report(formatAskFormActivity(editor, ++seq, latest)), 1000);
  return {
    change(data: AskFormData) { latest = data; throttle.notify(); },
    cancel: throttle.cancel,
  };
}
