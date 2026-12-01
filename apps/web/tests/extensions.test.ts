import { test } from "node:test";
import assert from "node:assert/strict";
import { findExtensionToken } from "../src/lib/extensions.js";

test("Codex $, Claude /, and legacy @ autocomplete respect token boundaries", () => {
  assert.equal(findExtensionToken("Use $figma:design", "codex")?.query, "figma:design");
  assert.equal(findExtensionToken("/plugin:skill", "claude")?.query, "plugin:skill");
  assert.equal(findExtensionToken("@skill", "claude")?.query, "skill");
  for (const value of ["@@agent", "me@example.com", "/Users/me/file", "$skill with args", "https://example.com"]) assert.equal(findExtensionToken(value, "claude"), null, value);
  assert.equal(findExtensionToken("/review", "codex"), null);
});
