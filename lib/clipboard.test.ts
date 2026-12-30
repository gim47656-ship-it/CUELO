import assert from "node:assert/strict";
import { test } from "bun:test";
import { copyText } from "./clipboard";
import { installDom } from "./test-dom";

test("legacy copy rejects a refusal or exception without leaving the source in the page", async () => {
  const dom = installDom();
  try {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    document.execCommand = () => false;
    await assert.rejects(copyText("not copied"), { name: "NotAllowedError" });
    assert.equal(document.querySelector("textarea"), null);
    assert.equal(document.activeElement, trigger);

    const error = new Error("clipboard unavailable");
    document.execCommand = () => { throw error; };
    await assert.rejects(copyText("private draft"), error);
    assert.equal(document.querySelector("textarea"), null);
    assert.equal(document.activeElement, trigger);
  } finally {
    await dom.restore();
  }
});
