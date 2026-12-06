// 使い方: node tests/self-reload.mjs <拡張のディレクトリ>  （build.json が変わったら自分を読み込み直すか）
// --load-extension で入れた拡張は chrome.runtime.reload() のあと戻ってこないので、reload は差し替えて呼ばれたかだけを見る
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { prepareExtension } from "./test-extension.mjs";

let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message.replaceAll("\n", "\n     ")}`);
  }
};

async function launch(ext) {
  const ctx = await chromium.launchPersistentContext("", { channel: "chromium", executablePath: process.env.CHROME_BIN || undefined, headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  // 起動時に build.json を読み、alarm を登録し終えるのを待つ
  await new Promise((r) => setTimeout(r, 1000));
  await sw.evaluate(() => {
    globalThis.reloads = 0;
    chrome.runtime.reload = () => globalThis.reloads++;
  });
  return { ctx, sw };
}

const writeBuild = (ext, build) => writeFileSync(join(ext, "build.json"), JSON.stringify({ build }));
const reloadsAfterCheck = (sw) => sw.evaluate(async () => (await checkBuild(), globalThis.reloads));

{
  const ext = prepareExtension(process.argv[2]);
  rmSync(join(ext, "build.json"), { force: true });
  const { ctx, sw } = await launch(ext);
  await check("build.json が無ければ見張らない", async () => {
    assert.deepEqual(await sw.evaluate(() => chrome.alarms.getAll()), []);
    assert.equal(await reloadsAfterCheck(sw), 0);
  });
  await ctx.close();
}

{
  const ext = prepareExtension(process.argv[2]);
  writeBuild(ext, "aaa");
  const { ctx, sw } = await launch(ext);

  await check("起動したときの build を覚え、1 分ごとに見る", async () => {
    assert.equal(await sw.evaluate(() => chrome.storage.session.get("startedBuild").then((s) => s.startedBuild)), "aaa");
    const [alarm] = await sw.evaluate(() => chrome.alarms.getAll());
    assert.equal(alarm?.periodInMinutes, 1);
  });
  await check("build が同じなら読み込み直さない", async () => {
    assert.equal(await reloadsAfterCheck(sw), 0);
  });

  writeBuild(ext, "bbb");
  await check("翻訳中は読み込み直さない", async () => {
    await sw.evaluate(() => (browserBusy = true));
    assert.equal(await reloadsAfterCheck(sw), 0);
    await sw.evaluate(() => (browserBusy = false));
  });
  await check("順番待ちがあるときも読み込み直さない", async () => {
    await sw.evaluate(() => queue.push({ tabId: -1 }));
    assert.equal(await reloadsAfterCheck(sw), 0);
    await sw.evaluate(() => queue.splice(0));
  });
  await check("build が変わり、翻訳していなければ読み込み直す", async () => {
    assert.equal(await reloadsAfterCheck(sw), 1);
  });
  await ctx.close();
}

process.exit(failed ? 1 : 0);
