// 使い方: node --test tests/sha256.test.mjs
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256Hex } from "../chrome-extension/sha256.js";

const expected = (buf) => createHash("sha256").update(buf).digest("hex");

test("パディングとブロックの境界をまたぐ長さでも標準実装と一致する", async () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000]) {
    const buf = randomBytes(n);
    assert.equal(await sha256Hex(new Blob([buf])), expected(buf), `length ${n}`);
  }
});

test("ストリームがブロックの途中で分割されても結果は変わらない", async () => {
  const buf = randomBytes(300_001);
  const sizes = [1, 63, 64, 65, 1000, 4097];
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0, k = 0; i < buf.length; k++) {
        const n = sizes[k % sizes.length];
        c.enqueue(new Uint8Array(buf.subarray(i, i + n)));
        i += n;
      }
      c.close();
    },
  });
  assert.equal(await sha256Hex({ stream: () => stream }), expected(buf));
});

test("512MiB を超えてビット長が 32 ビットに収まらなくても標準実装と一致する", async () => {
  const chunk = randomBytes(1 << 20);
  const count = 513;
  const h = createHash("sha256");
  for (let i = 0; i < count; i++) h.update(chunk);
  let sent = 0;
  const stream = new ReadableStream({
    pull(c) {
      if (sent++ < count) c.enqueue(new Uint8Array(chunk));
      else c.close();
    },
  });
  assert.equal(await sha256Hex({ stream: () => stream }), h.digest("hex"));
});
