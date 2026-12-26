import assert from "node:assert/strict";
import test from "node:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { buildKnownSongSourceQuery } from "../src/knownSongs.js";

test("実績プールの元は公開済みの選曲だけで、日時パラメータを渡さない", () => {
  const query = new PgDialect().sqlToQuery(buildKnownSongSourceQuery());
  assert.match(query.sql, /status = 'published'/);
  assert.match(query.sql, /distinct on \(song_key\)/);
  assert.deepEqual(query.params, []);
});
