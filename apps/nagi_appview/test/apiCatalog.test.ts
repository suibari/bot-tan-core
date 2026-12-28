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

// 認証必須の XRPC は permission set に入っていないと、OAuth セッションから PDS 経由で
// 呼んだときに拒否される（nagi_client #566: getHomeDigest / ackHomeDigest が漏れて
// おるすばんbotたんの要約が表示されなかった）。意図的に入れない例外は、理由付きで
// ここに書く。理由の無い例外と、不要になった例外はテストで落とす。
const PERMISSION_SET_ALLOWLIST: Record<string, string> = {
  // "com.suibari.nagi.example": "permission set に入れない理由",
};

test("認証必須の XRPC はすべて permission set に入っている（例外は理由付き allowlist）", () => {
  const required = collectCatalog().routes.filter((r) => r.auth === "required");
  // ルート解析が壊れて空振り（0件で合格）しないよう、件数と今回漏れた2件を固定する。
  assert.ok(required.length >= 50, `認証必須ルートが少なすぎる: ${required.length}`);
  for (const nsid of ["com.suibari.nagi.getHomeDigest", "com.suibari.nagi.ackHomeDigest"])
    assert.ok(
      required.some((r) => r.nsid === nsid && r.inPermissionSet),
      `${nsid} が認証必須ルートとして permission set に入っていない`,
    );

  const missing = required.filter((r) => !r.inPermissionSet).map((r) => r.nsid);
  assert.deepEqual(
    missing.filter((nsid) => !(nsid in PERMISSION_SET_ALLOWLIST)),
    [],
    "appviewAccess.json の lxm と nagi_client の baseScopes の両方へ追加する。" +
      "意図的に入れない場合は理由付きで PERMISSION_SET_ALLOWLIST へ書く",
  );
  for (const [nsid, reason] of Object.entries(PERMISSION_SET_ALLOWLIST)) {
    assert.ok(reason.trim(), `${nsid}: allowlist には理由が要る`);
    assert.ok(
      missing.includes(nsid),
      `${nsid}: permission set に入った／認証必須でなくなったので allowlist から外す`,
    );
  }
});
