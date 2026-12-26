import assert from "node:assert/strict";
import test from "node:test";
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";

const { pngSize } = await import("../src/routes/botSprite.js");

test("pngSize reads the width and height from the PNG header", () => {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(128, 16);
  header.writeUInt32BE(96, 20);
  assert.deepEqual(pngSize(header.toString("base64")), { width: 128, height: 96 });
  assert.equal(pngSize(Buffer.from("not a png at all, really").toString("base64")), null);
});
