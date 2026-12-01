import type { FormField, FormSpan } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import type { HtmlFormValue } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";

export type { ChoiceField, FormField, FormSpan, TextField } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";

/** Submitted value of one control, as the core's `HtmlFormValue` defines it. */
export type AskFormValue = HtmlFormValue;

/** Answers by control `name` (the core's `HtmlFormData`). */
export type AskFormData = Record<string, AskFormValue>;

/**
 * One renderable unit of a section. Unlike the core's block, a field is referenced by its index in
 * {@link AskFormModel.fields} and a picture is already resolved to a `data:` URI (or null when it
 * could not be loaded), so the browser never fetches an address the agent wrote.
 */
export type AskFormBlock =
  | { kind: "text"; spans: FormSpan[]; heading: boolean }
  | { kind: "list"; items: FormSpan[][]; ordered: boolean }
  | { kind: "pre"; text: string }
  | { kind: "mermaid"; source: string }
  | { kind: "table"; rows: FormSpan[][][]; headerRows: number }
  | { kind: "image"; src: string | null; alt: string }
  | { kind: "field"; index: number };

export interface AskFormSection {
  title: FormSpan[];
  blocks: AskFormBlock[];
}

export interface AskFormCard {
  name: string;
  yes: string;
  no: string;
  blocks: AskFormBlock[];
}

/**
 * JSON form model the server sends to the browser: the parsed `<form>` with named controls and cards.
 * It carries text spans and values, never markup, so nothing the model wrote reaches the DOM as HTML.
 */
export interface AskFormModel {
  sections: AskFormSection[];
  /** Present on deck requests. Older form payloads have only sections and fields. */
  cards?: AskFormCard[];
  /** Named fields in document order; `AskFormBlock` `field` blocks point here. */
  fields: FormField[];
  hidden: [name: string, value: string][];
}

/** Why a value is not acceptable, as a code the UI turns into text in its own language. */
export type AskFieldError =
  | { code: "required" }
  | { code: "selectAtLeastOne" }
  | { code: "enterNumber" }
  | { code: "min"; value: number }
  | { code: "max"; value: number }
  | { code: "minLength"; value: number }
  | { code: "maxLength"; value: number }
  | { code: "email" }
  | { code: "url" }
  | { code: "pattern"; pattern: string };

/** `extension_ui_input` data a timed form sends: this prefix, then the form's current values as JSON. */
export const ASK_FORM_ACTIVITY_PREFIX = "activity:form:";
/**
 * Marks an ordered report after {@link ASK_FORM_ACTIVITY_PREFIX}: `v2:<editor>:<seq>:<values JSON>`. Each
 * open card has its own editor id and counts its reports up from 1, so the server can drop a report that
 * arrives after a newer one from the same card (#83). Plain JSON after the prefix is the older format.
 */
export const ASK_FORM_ORDERED_ACTIVITY_TAG = "v2:";

export function formatAskFormActivity(editor: string, seq: number, data: AskFormData): string {
  return `${ASK_FORM_ACTIVITY_PREFIX}${ASK_FORM_ORDERED_ACTIVITY_TAG}${editor}:${seq}:${JSON.stringify(data)}`;
}
