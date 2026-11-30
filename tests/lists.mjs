// 使い方: node tests/lists.mjs <拡張のディレクトリ>  （モデルの出力を固定して、リストの短い項目を訳すかを確かめる）
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { prepareExtension } from "./test-extension.mjs";

const ext = prepareExtension(process.argv[2]);
const html = readFileSync(new URL("./site/lists.html", import.meta.url));
const srv = createServer((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(html)).listen(8899, "127.0.0.1");
const ctx = await chromium.launchPersistentContext("", { channel: "chromium", executablePath: process.env.CHROME_BIN || undefined, headless: true,
  viewport: { width: 1100, height: 900 }, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });

let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message.replaceAll("\n", "\n     ")}`);
  }
};

try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate(() => {
    globalThis.completeInBrowser = async ({ text }) => `訳: ${text}`;
  });
  for (const mode of ["replace", "bilingual"]) {
    await sw.evaluate((pageMode) => chrome.storage.local.set({ settings: { engine: "browser-2b", pageMode } }), mode);
    const page = await ctx.newPage();
    await page.goto("http://127.0.0.1:8899/");
    await page.waitForTimeout(300);
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({})).sort((a, b) => b.id - a.id)[0].id);
    const call = (fn) => sw.evaluate(([id, f]) => run(id, 0, new Function(`return globalThis.__plamoTranslate?.${f}()`)), [tabId, fn]);
    const inspect = () => sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id, frameIds: [0] }, func: () => globalThis.__plamoTranslate?.inspect() }))[0]?.result ?? null, tabId);
    await call("translatePage");
    for (let i = 0; i < 80 && !/翻訳済み/.test((await inspect())?.status ?? ""); i++) await page.waitForTimeout(100);

    const read = await page.evaluate(() => {
      const own = (id) => {
        const el = document.getElementById(id);
        return [...el.querySelectorAll("plamo-tr")].find((tr) => tr.closest("li, p, div, button") === el || tr.parentElement.parentElement === el)?.textContent ?? null;
      };
      const ids = ["parent", "long", "short", "loose", "code", "menu", "nav", "user", "button", "label", "seealso", "related", "articlecode", "author", "share"];
      const tr = document.querySelector("#parent > plamo-tr");
      const list = document.querySelector("#parent > ul");
      return {
        ...Object.fromEntries(ids.map((id) => [id, own(id)])),
        beforeList: !!tr && !!(tr.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    });
    check(`${mode}: 訳す項目があるリストでは、親や入れ子の短い項目も訳す`, () => {
      assert.deepEqual([read.parent, read.long, read.short, read.loose], ["訳: Laws", "訳: The Unix Philosophy", "訳: Amdahl's Law", "訳: Moore's Law"]);
    });
    check(`${mode}: 子リストを持つ項目の訳文は、子リストより前に出す`, () => assert.equal(read.beforeList, true));
    check(`${mode}: コードだけの項目は訳さない`, () => assert.equal(read.code, null));
    check(`${mode}: 短い項目だけのリスト、nav、li 内の div やボタン、短い段落は訳さない`, () => {
      assert.deepEqual([read.menu, read.nav, read.user, read.button, read.label], [null, null, null, null, null]);
    });
    check(`${mode}: article の中では、短い段落と、短い項目だけのリストも訳す`, () => {
      assert.deepEqual([read.seealso, read.related], ["訳: See also:", "訳: Brooks' Law"]);
    });
    check(`${mode}: article の中でも、コードだけの項目、div、ボタンの短い語は訳さない`, () => {
      assert.deepEqual([read.articlecode, read.author, read.share], [null, null, null]);
    });
    await page.close();
  }
} finally {
  await ctx.close();
  srv.close();
}
process.exitCode = failed ? 1 : 0;
