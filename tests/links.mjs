// 使い方: node tests/links.mjs <拡張のディレクトリ>  （モデルの出力を固定して、訳文のリンクを確かめる）
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { prepareExtension } from "./test-extension.mjs";

const OUTPUTS = {
  "Read the <a1>guide</a1> before you open <a2>an issue</a2> here.": "<a2>Issue</a2> を作る前に<a1>ガイド</a1>を読んでください。",
  "Please check <a1>the first page</a1> and <a2>the second page</a2> today.": "今日は<a1>最初のページ</a1>と 2 ページ目を確認してください。",
  "This whole sentence is one link": "この文全体が <img src=x> リンクです",
  "Look at the picture next to this text": "この文の横の画像を見てください",
  "The literal <a1> tag is described in the manual": "<a1> タグはマニュアルで説明されています",
  "This card is wrapped by its link": "このカードはリンクで囲まれています",
};

const ext = prepareExtension(process.argv[2]);
const html = readFileSync(new URL("./site/links.html", import.meta.url));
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
  await sw.evaluate((outputs) => {
    globalThis.completeInBrowser = async ({ text }) => outputs[text] ?? `訳: ${text}`;
  }, OUTPUTS);

  for (const mode of ["replace", "bilingual"]) {
    await sw.evaluate((pageMode) => chrome.storage.local.set({ settings: { engine: "browser-2b", pageMode } }), mode);
    const page = await ctx.newPage();
    await page.goto("http://127.0.0.1:8899/");
    await page.waitForTimeout(300);
    const before = await page.evaluate(() => document.body.innerHTML);
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({})).sort((a, b) => b.id - a.id)[0].id);
    const call = (fn) => sw.evaluate(([id, f]) => run(id, 0, new Function(`return globalThis.__plamoTranslate?.${f}()`)), [tabId, fn]);
    const inspect = () => sw.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id, frameIds: [0] }, func: () => globalThis.__plamoTranslate?.inspect() }))[0]?.result ?? null, tabId);
    await call("translatePage");
    for (let i = 0; i < 80 && !/翻訳済み/.test((await inspect())?.status ?? ""); i++) await page.waitForTimeout(100);

    const read = (sel) => page.evaluate((s) => {
      const block = document.querySelector(s);
      const tr = block.querySelector("plamo-tr");
      const links = (root) => [...root.querySelectorAll("a[href]")].filter((a) => a.checkVisibility()).map((a) => [a.textContent.trim(), a.getAttribute("href")]);
      return { text: tr?.textContent, links: tr ? links(tr) : [], visible: links(block), images: tr?.querySelectorAll("img").length };
    }, sel);

    const reordered = await read("#reordered");
    check(`${mode}: 語順が変わっても、訳文の言葉が元のリンク先につながる`, () => {
      assert.equal(reordered.text, "Issue を作る前にガイドを読んでください。");
      assert.deepEqual(reordered.links, [["Issue", "/issue"], ["ガイド", "/guide"]]);
    });
    const broken = await read("#broken");
    check(`${mode}: 目印が欠けた段落は、原文のリンクを残し、訳文に目印を出さない`, () => {
      assert.equal(broken.text, "今日は最初のページと 2 ページ目を確認してください。");
      assert.deepEqual(broken.visible, [["the first page", "/first"], ["the second page", "/second"]]);
    });
    const whole = await read("#whole");
    check(`${mode}: 全体がリンクの段落は訳文全体がリンクになり、出力を HTML として扱わない`, () => {
      assert.deepEqual(whole.links, [["この文全体が <img src=x> リンクです", "/whole"]]);
      assert.equal(whole.images, 0);
    });
    const image = await read("#image");
    check(`${mode}: 文字のないリンクも消えない`, () => {
      assert.equal(image.text, "この文の横の画像を見てください");
      assert.ok(image.visible.some(([, href]) => href === "/image"));
    });
    const literal = await read("#literal");
    check(`${mode}: 原文に目印と同じ表記があっても、その表記を消さず、リンクも残す`, () => {
      assert.ok(literal.text.includes("<a1>"));
      assert.ok(literal.visible.some(([, href]) => href === "/manual"));
    });
    const card = await page.evaluate(() => {
      const tr = document.querySelector("#card plamo-tr");
      return { href: tr?.closest("a")?.getAttribute("href"), nested: tr?.querySelectorAll("a").length };
    });
    check(`${mode}: リンクの中にある段落では、リンクを入れ子にしない`, () => assert.deepEqual(card, { href: "/card", nested: 0 }));

    if (mode === "replace") {
      await page.evaluate(() => (location.hash = "named"));
      const jumped = await page.evaluate(() => document.querySelector(":target")?.checkVisibility());
      check("replace: ページ内リンクの移動先になっているリンクへ移動できる", () => assert.equal(jumped, true));
    }
    await call("restorePage");
    const after = await page.evaluate(() => document.body.innerHTML);
    check(`${mode}: 元に戻すとページが翻訳前と同じになる`, () => assert.equal(after, before));
    await page.close();
  }
} finally {
  await ctx.close();
  srv.close();
}
process.exitCode = failed ? 1 : 0;
