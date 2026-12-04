import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import test from "node:test";

// goat lex publish は、input / output の schema が object・ref・union 以外の lexicon を
// 1つでも含むと全体の公開を止める（"body type can only have object, ref, or union schema"）。
const root = new URL("../../lexicons/", import.meta.url);

function lexiconFiles(dir: URL): URL[] {
  return readdirSync(dir).flatMap((name) => {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) return lexiconFiles(new URL(`${name}/`, dir));
    return name.endsWith(".json") ? [url] : [];
  });
}

test("XRPC の input / output の schema は object・ref・union のどれか", () => {
  const bad: string[] = [];
  for (const file of lexiconFiles(root)) {
    const lexicon = JSON.parse(readFileSync(file, "utf8"));
    for (const [defName, def] of Object.entries<Record<string, { schema?: { type?: string } }>>(lexicon.defs ?? {})) {
      for (const body of ["input", "output"]) {
        const type = def[body]?.schema?.type;
        if (type !== undefined && !["object", "ref", "union"].includes(type))
          bad.push(`${lexicon.id}#${defName} ${body}: ${type}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
