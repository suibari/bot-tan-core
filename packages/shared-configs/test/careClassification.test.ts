import assert from "node:assert/strict";
import test from "node:test";
import { AI_FEATURE_KEYS, CARE_CLASSIFICATION } from "../src/index.js";

test("すべての機能キーに、つらい話への配慮の要否と理由がある", () => {
  assert.deepEqual(Object.keys(CARE_CLASSIFICATION).sort(), [...AI_FEATURE_KEYS].sort());
  for (const [key, { care, reason }] of Object.entries(CARE_CLASSIFICATION)) {
    assert.ok(["required", "partial", "exempt"].includes(care), key);
    assert.ok(reason.trim().length > 4, `${key} の理由が無い`);
  }
});
