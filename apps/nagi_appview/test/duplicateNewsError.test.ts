import assert from "node:assert/strict";
import test from "node:test";
import { duplicateNewsError } from "../src/services/userNewsSubmissions.js";

const ref = { uri: "at://did:plc:a/com.suibari.nagi.news/1", cid: "bafy" };

test("duplicate_news carries the existing news ref", () => {
  const error = duplicateNewsError({ ...ref, hiddenAt: null });
  assert.equal(error.status, 409);
  assert.equal(error.error, "duplicate_news");
  assert.deepEqual(error.details, { existing: ref });
});

test("hidden news is not offered for quoting", () => {
  const error = duplicateNewsError({ ...ref, hiddenAt: new Date() });
  assert.equal(error.error, "duplicate_news");
  assert.equal(error.details, undefined);
});
