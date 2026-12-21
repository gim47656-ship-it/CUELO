import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { serializeHeaderRows, setCompatBool, updateHeaderRow } from "./models-config-helpers";
import { ModelsConfig, API_OPTIONS } from "./ModelsConfig";
import { PROVIDER_ICONS } from "./models-config/ProviderIcon";
import { I18nProvider } from "../hooks/useI18n";


test("disabling the developer role writes an explicit false override", () => {
  assert.deepEqual(
    setCompatBool({ compat: { supportsStore: true } }, "supportsDeveloperRole", false),
    { compat: { supportsStore: true, supportsDeveloperRole: false } },
  );
});

test("editing a header preserves row order and stable identities", () => {
  const rows = [
    { id: 10, name: "X-First", value: "one" },
    { id: 11, name: "X-Second", value: "two" },
  ];
  const updated = updateHeaderRow(rows, 10, { name: "X-First-Edited" });

  assert.deepEqual(updated.map(({ id, name }) => ({ id, name })), [
    { id: 10, name: "X-First-Edited" },
    { id: 11, name: "X-Second" },
  ]);
  assert.deepEqual(serializeHeaderRows(updated), {
    "X-First-Edited": "one",
    "X-Second": "two",
  });
});

test("blank header drafts are omitted until they have a name", () => {
  const rows = [
    { id: 1, name: "X-Existing", value: "kept" },
    { id: 2, name: "", value: "draft value" },
  ];

  assert.deepEqual(serializeHeaderRows(rows), { "X-Existing": "kept" });
  assert.deepEqual(
    serializeHeaderRows(updateHeaderRow(rows, 2, { name: "X-Draft" })),
    { "X-Existing": "kept", "X-Draft": "draft value" },
  );
});

// Until models.yml has been read the editor holds an empty placeholder; saving it would erase the file.
test("Save stays disabled while the stored config is still loading", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ModelsConfig, { onClose() {}, embedded: true })),
  );
  const save = html.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<span>Save<\/span><\/button>/)?.[0];
  assert.ok(save, "the footer Save button is rendered");
  assert.match(save, /\sdisabled=""/);
});

test("provider API options and icons list no Google entry", () => {
  const names = [...API_OPTIONS, ...Object.keys(PROVIDER_ICONS)];
  assert.ok(names.length > 0);
  assert.deepEqual(names.filter((name) => /google|gemini|vertex|aistudio/i.test(name)), []);
});
