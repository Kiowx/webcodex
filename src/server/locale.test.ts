import assert from "node:assert/strict";
import test from "node:test";
import { resolveWebLocale } from "./locale";

test("Web locale defaults to Simplified Chinese", () => {
  assert.equal(resolveWebLocale({}), "zh-CN");
  assert.equal(resolveWebLocale({ CODEX_WEB_LOCALE: "" }), "zh-CN");
  assert.equal(resolveWebLocale({ CODEX_WEB_LOCALE: "not a locale" }), "zh-CN");
});

test("Web locale accepts and canonicalizes an explicit override", () => {
  assert.equal(resolveWebLocale({ CODEX_WEB_LOCALE: " en-us " }), "en-US");
  assert.equal(resolveWebLocale({ CODEX_WEB_LOCALE: "zh-tw" }), "zh-TW");
});
