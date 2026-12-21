import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderMessageSlots } from "./slots";
import { enLocale } from "./messages/en";
import { koLocale } from "./messages/ko";

test("renders slots as elements and keeps unknown slots as text", () => {
  const html = renderToStaticMarkup(
    <p>{renderMessageSlots("{command}를 실행하거나 {path}를 여세요 {missing}", {
      command: <code>cuelo --reset-password</code>,
      path: <code>/recover</code>,
    })}</p>,
  );
  assert.equal(html, "<p><code>cuelo --reset-password</code>를 실행하거나 <code>/recover</code>를 여세요 {missing}</p>");
});

test("the password, recovery and MCP screens have Korean copy with the same slots", () => {
  const keys = Object.keys(enLocale.messages).filter((key) => /^(access|recover|mcp)\./.test(key));
  assert.ok(keys.length > 40);
  const slots = (message: string) => (message.match(/\{[\w.-]+\}/g) ?? []).sort();
  for (const key of keys) {
    const korean = koLocale.messages[key as keyof typeof koLocale.messages];
    const english = enLocale.messages[key as keyof typeof enLocale.messages];
    assert.match(korean, /[가-힣]/, key);
    assert.deepEqual(slots(korean), slots(english), key);
  }
});
