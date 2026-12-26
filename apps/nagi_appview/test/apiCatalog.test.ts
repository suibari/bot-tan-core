import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { catalogPath, collectCatalog, renderCatalog } from "../scripts/apiCatalog.js";

test("docs/nagi-api.md が lexicon とルート定義から生成した内容と一致する", () => {
  assert.equal(
    readFileSync(catalogPath, "utf8"),
    renderCatalog(),
    "pnpm --filter nagi-appview api-catalog で再生成する",
  );
});

test("lexicon のある query/procedure はすべてルートに見つかる", () => {
  assert.deepEqual(collectCatalog().lexiconWithoutRoute, []);
});

test("認証の種類をルート定義から読み取れている", () => {
  const byNsid = new Map(collectCatalog().endpoints.map((e) => [e.nsid, e]));
  assert.equal(byNsid.get("com.suibari.nagi.getReactionSenders")?.auth, "required");
  assert.equal(byNsid.get("com.suibari.nagi.getTimeline")?.auth, "optional");
  assert.equal(byNsid.get("com.suibari.nagi.searchTags")?.auth, "none");
});
