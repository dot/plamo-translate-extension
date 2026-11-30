import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// activeTab はユーザーの操作がないと有効にならず、テストからは使えない。
// 配布する manifest の権限を広げないよう、一時コピーにだけテスト用サイトの権限を足す
export function prepareExtension(src) {
  const dir = join(mkdtempSync(join(tmpdir(), "plamo-ext-")), "extension");
  cpSync(resolve(src), dir, { recursive: true });
  const path = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.host_permissions.push("http://127.0.0.1/*");
  writeFileSync(path, JSON.stringify(manifest, null, 2));
  return dir;
}
