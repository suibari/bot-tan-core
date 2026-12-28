import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// docs/nagi-api.md を lexicon・ルート定義・permission set から組み立てる。
// 手で書いた一覧は古くなるため、ここで生成し、テストで差分を検出する。

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");
const lexiconDir = join(repoRoot, "packages/nagi-lexicon/lexicons/com/suibari/nagi");
const routesFile = join(repoRoot, "apps/nagi_appview/src/routes/xrpc.ts");
const constantsFile = join(repoRoot, "packages/nagi-lexicon/src/constants.ts");
export const catalogPath = join(repoRoot, "docs/nagi-api.md");

const NSID_PREFIX = "com.suibari.nagi.";

type Auth = "none" | "optional" | "required";
type Endpoint = {
  nsid: string;
  kind: "query" | "procedure";
  method: "GET" | "POST";
  auth: Auth;
  inPermissionSet: boolean;
  description: string;
};

const readLexicons = () => {
  const lexicons = new Map<string, { type: string; description: string }>();
  for (const file of readdirSync(lexiconDir)) {
    if (!file.endsWith(".json")) continue;
    const doc = JSON.parse(readFileSync(join(lexiconDir, file), "utf8"));
    const main = doc.defs?.main;
    if (!main) continue;
    lexicons.set(doc.id, { type: main.type, description: main.description ?? "" });
  }
  return lexicons;
};

// NAGI 定数のキーから NSID を引く。ルート定義は `NAGI.<key>` で書かれている。
const readNagiKeys = () => {
  const source = readFileSync(constantsFile, "utf8");
  const block = source.slice(source.indexOf("export const NAGI = {"));
  const end = block.indexOf("\n} as const;") >= 0 ? block.indexOf("\n} as const;") : block.indexOf("\n};");
  const keys = new Map<string, string>();
  for (const m of block.slice(0, end).matchAll(/^\s*([A-Za-z0-9_]+):\s*"([^"]+)"/gm))
    keys.set(m[1]!, m[2]!);
  return keys;
};

const authOf = (rest: string): Auth =>
  rest.startsWith("requiredServiceAuth(")
    ? "required"
    : rest.startsWith("optionalServiceAuth(")
      ? "optional"
      : "none";

const readRoutes = (nagiKeys: Map<string, string>) => {
  const source = readFileSync(routesFile, "utf8");
  const routes = new Map<string, { method: "GET" | "POST"; auth: Auth }>();
  const nsidOf = (key: string) => {
    const nsid = nagiKeys.get(key);
    if (!nsid) throw new Error(`NAGI.${key} が constants.ts に見つからない`);
    return nsid;
  };
  const methodOf = (m: string) => (m === "get" ? "GET" : "POST");

  for (const m of source.matchAll(/xrpc\.(get|post)\(\s*`\/\$\{NAGI\.([A-Za-z0-9_]+)\}`\s*,\s*/g)) {
    const rest = source.slice(m.index! + m[0].length, m.index! + m[0].length + 40);
    routes.set(nsidOf(m[2]!), { method: methodOf(m[1]!), auth: authOf(rest) });
  }
  // `for (const [nsid, ...] of [[NAGI.a, ...], ...] as const) xrpc.get(`/${nsid}`, ...)` の形。
  for (const m of source.matchAll(
    /for \(const \[nsid\b[^\]]*\] of \[([\s\S]*?)\] as const\)\s*xrpc\.(get|post)\(\s*`\/\$\{nsid\}`\s*,\s*/g,
  )) {
    const rest = source.slice(m.index! + m[0].length, m.index! + m[0].length + 40);
    for (const key of m[1]!.matchAll(/NAGI\.([A-Za-z0-9_]+)/g))
      routes.set(nsidOf(key[1]!), { method: methodOf(m[2]!), auth: authOf(rest) });
  }
  return routes;
};

const readPermissionSet = () => {
  const doc = JSON.parse(readFileSync(join(lexiconDir, "appviewAccess.json"), "utf8"));
  const lxm = new Set<string>();
  for (const p of doc.defs.main.permissions)
    if (p.resource === "rpc") for (const id of p.lxm) lxm.add(id);
  return lxm;
};

const firstSentence = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  const i = flat.indexOf("。");
  const head = i >= 0 ? flat.slice(0, i + 1) : flat;
  return head.replace(/\|/g, "\\|");
};

export const collectCatalog = () => {
  const lexicons = readLexicons();
  const routes = readRoutes(readNagiKeys());
  const permissionSet = readPermissionSet();

  const endpoints: Endpoint[] = [];
  const routeWithoutLexicon: string[] = [];
  const lexiconWithoutRoute: string[] = [];

  for (const [nsid, route] of routes) {
    const lex = lexicons.get(nsid);
    if (!lex) {
      routeWithoutLexicon.push(nsid);
      continue;
    }
    endpoints.push({
      nsid,
      kind: lex.type === "query" ? "query" : "procedure",
      method: route.method,
      auth: route.auth,
      inPermissionSet: permissionSet.has(nsid),
      description: firstSentence(lex.description),
    });
  }
  for (const [nsid, lex] of lexicons)
    if ((lex.type === "query" || lex.type === "procedure") && !routes.has(nsid))
      lexiconWithoutRoute.push(nsid);

  endpoints.sort((a, b) => a.nsid.localeCompare(b.nsid));
  routeWithoutLexicon.sort();
  lexiconWithoutRoute.sort();
  // lexicon の無いルート（getDiaries など）も含めた全ルート。認証必須 XRPC が
  // permission set から漏れていないかのテスト（apiCatalog.test.ts）が使う。
  const allRoutes = [...routes]
    .map(([nsid, route]) => ({
      nsid,
      method: route.method,
      auth: route.auth,
      inPermissionSet: permissionSet.has(nsid),
    }))
    .sort((a, b) => a.nsid.localeCompare(b.nsid));
  return { endpoints, routes: allRoutes, routeWithoutLexicon, lexiconWithoutRoute };
};

const AUTH_LABEL: Record<Auth, string> = {
  none: "不要",
  optional: "任意",
  required: "必須",
};

export const renderCatalog = () => {
  const { endpoints, routeWithoutLexicon, lexiconWithoutRoute } = collectCatalog();
  const short = (nsid: string) => nsid.replace(NSID_PREFIX, "");
  const row = (e: Endpoint) =>
    `| \`${short(e.nsid)}\` | ${e.method} | ${AUTH_LABEL[e.auth]} | ${e.inPermissionSet ? "○" : ""} | ${e.description} |`;

  const lines = [
    "<!-- このファイルは生成物。手で編集しない。更新: pnpm --filter nagi-appview api-catalog -->",
    "",
    "# Nagi AppView XRPC 一覧",
    "",
    "Nagi AppView が提供する `com.suibari.nagi.*` のXRPCの一覧です。外部から使う前に、[nagi-api-policy.md](nagi-api-policy.md) の方針をお読みください。",
    "",
    "- 出典：`packages/nagi-lexicon/lexicons/com/suibari/nagi/`（説明の先頭の一文）、`apps/nagi_appview/src/routes/xrpc.ts`（メソッドと認証）、`appviewAccess.json`（permission set）から生成しています。",
    "- 認証：「必須」は、利用者のPDSへ `atproto-proxy: did:web:nagi-api.suibari.com#nagi_appview` を付けて送ります。「任意」は、認証があれば閲覧者に合わせた結果を返します。「不要」は誰でも呼べます。",
    "- PS：permission set `com.suibari.nagi.appviewAccess` に含まれるものです。含まれないRPCをOAuthで呼ぶには、`rpc:<NSID>?aud=*` を個別に要求してください。",
    "- 引数と応答の型は、各lexiconを正とします。",
    "",
    `## エンドポイント（${endpoints.length}件）`,
    "",
    "| NSID（`com.suibari.nagi.` 省略） | メソッド | 認証 | PS | 説明 |",
    "| --- | --- | --- | --- | --- |",
    ...endpoints.map(row),
    "",
  ];

  if (routeWithoutLexicon.length || lexiconWithoutRoute.length) {
    lines.push("## lexiconの無いエンドポイント", "");
    if (routeWithoutLexicon.length)
      lines.push(
        "次のエンドポイントにはlexiconがありません。Nagiクライアント専用で、引数と応答の型は公開していません。",
        "",
        ...routeWithoutLexicon.map((n) => `- \`${short(n)}\``),
        "",
      );
    if (lexiconWithoutRoute.length)
      lines.push(
        "次のlexiconは、`xrpc.ts` にルートが見つかりません。",
        "",
        ...lexiconWithoutRoute.map((n) => `- \`${short(n)}\``),
        "",
      );
  }
  return lines.join("\n");
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(catalogPath, renderCatalog());
  console.log(`wrote ${catalogPath}`);
}
