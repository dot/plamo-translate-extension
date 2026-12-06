const MAX_CHARS = 8000;
const HISTORY_PAIRS = 3;
const HISTORY_MAX = 50;
const DEFAULT_SETTINGS = { engine: "browser-2b", form: "polite", saveHistory: false };
const JA_CHAR = /[぀-ヿ㐀-鿿ｦ-ﾟ]/g;
const LATIN_CHAR = /[A-Za-z]/g;

let settings = { ...DEFAULT_SETTINGS };
const settingsLoaded = chrome.storage.local
  .get("settings")
  .then(({ settings: s }) => (settings = { ...DEFAULT_SETTINGS, ...s }));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
  if (!settings.saveHistory) chrome.storage.local.remove("history");
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: "plamo-translate", title: "PLaMo で翻訳", contexts: ["selection"] });
  chrome.contextMenus.create({ id: "plamo-page", title: "このページを PLaMo で翻訳", contexts: ["page"] });
  chrome.contextMenus.create({ id: "plamo-page-restore", title: "ページ翻訳を元に戻す", contexts: ["page"] });
  chrome.contextMenus.create({ id: "plamo-history", title: "PLaMo 翻訳の履歴", contexts: ["page"] });
  chrome.contextMenus.create({ id: "plamo-settings", title: "PLaMo 翻訳の設定", contexts: ["page"] });
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.id == null) return;
  const frameId = info.frameId ?? 0;
  if (info.menuItemId === "plamo-translate") run(tab.id, frameId, () => globalThis.__plamoTranslate?.translateSelection());
  if (info.menuItemId === "plamo-page") run(tab.id, frameId, () => globalThis.__plamoTranslate?.translatePage());
  if (info.menuItemId === "plamo-page-restore") run(tab.id, frameId, () => globalThis.__plamoTranslate?.restorePage());
  if (info.menuItemId === "plamo-history") run(tab.id, frameId, () => globalThis.__plamoTranslate?.showHistory());
  if (info.menuItemId === "plamo-settings") chrome.runtime.openOptionsPage();
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (tab?.id == null) return;
  if (command === "translate-selection") run(tab.id, null, () => globalThis.__plamoTranslate?.translateSelection());
  if (command === "translate-page") run(tab.id, 0, () => globalThis.__plamoTranslate?.togglePage());
});

chrome.tabs.onRemoved.addListener((tabId) => cancelQueued(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => change.status === "loading" && cancelQueued(tabId));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  switch (msg?.type) {
    case "plamo:translate":
      if (tabId == null) return false;
      translateInto(tabId, sender.frameId ?? 0, msg.requestId, msg.text, msg.target || targetLang(msg.text), msg.context);
      return false;
    case "plamo:translate-block": {
      if (tabId == null) return false;
      const frameId = sender.frameId ?? 0;
      const onPartial =
        msg.blockId == null
          ? undefined
          : (text) =>
              chrome.tabs.sendMessage(tabId, { type: "plamo:block-partial", blockId: msg.blockId, text }, { frameId }).catch(() => {});
      enqueue(tabId, { text: msg.text, target: msg.target, history: [], context: msg.context, onPartial }).then(sendResponse);
      return true;
    }
    case "plamo:page-cancel":
      if (tabId != null) cancelQueued(tabId);
      return false;
    case "plamo:history:list":
      loadHistory().then(sendResponse);
      return true;
    case "plamo:history:clear":
      chrome.storage.local.set({ history: [] }).then(() => sendResponse([]));
      return true;
    case "plamo:engine-status":
      engineStatus().then(sendResponse);
      return true;
    case "plamo:delete-models":
      callOffscreen({ type: "delete-models" }).then(sendResponse, (e) => sendResponse({ error: String(e.message || e) }));
      return true;
    case "engine:ready":
      offscreenReadyResolve?.();
      return false;
    case "engine:progress":
      relayProgress(msg);
      return false;
    case "engine:partial":
      partialHandlers.get(msg.streamId)?.(msg.text);
      return false;
    default:
      return false;
  }
});

async function run(tabId, frameId, func) {
  const target = frameId == null ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
  try {
    // 全サイトに常駐させず、操作されたタブにだけ activeTab の権限で入れる（2 回目以降は content.js 側で何もしない）
    await chrome.scripting.executeScript({ target, files: ["content.js"] });
    await chrome.scripting.executeScript({ target, func });
  } catch (e) {
    // chrome:// や Web ストア、PDF ビューアーなど、拡張がスクリプトを入れられないページでは何もしない
    console.warn("PLaMo 翻訳: このページでは使えません", e);
  }
}

function targetLang(text) {
  const ja = (text.match(JA_CHAR) || []).length;
  const latin = (text.match(LATIN_CHAR) || []).length;
  return ja + latin > 0 && ja / (ja + latin) >= 0.3 ? "en" : "ja";
}

async function translateInto(tabId, frameId, requestId, text, target, context) {
  const send = (payload) =>
    chrome.tabs.sendMessage(tabId, { type: "plamo:update", requestId, target, ...payload }, { frameId }).catch(() => {});
  if (text.length > MAX_CHARS) {
    send({ error: `選択範囲が長すぎます（${MAX_CHARS.toLocaleString()}文字まで）`, done: true });
    return;
  }
  const paragraphs = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  send({ paragraphs: paragraphs.length });

  // 段落を並列に訳すと前の段落を参照できず「They」などの指示語を取り違えるため、直前の段落を対訳履歴にして順に訳す
  const pairs = [];
  const outputs = [];
  for (const [index, paragraph] of paragraphs.entries()) {
    // 選択範囲の翻訳はユーザーが待っているので、ページ翻訳の段落より先に処理する
    const onPartial = (partial) => send({ index, partial });
    const res = await enqueue(tabId, { text: paragraph, target, history: pairs.slice(-HISTORY_PAIRS), context, onPartial }, true);
    if (res.cancelled) return;
    if (res.error) {
      send({ index, error: res.error });
      if (res.fatal) break;
      continue;
    }
    pairs.push([paragraph, res.text]);
    outputs[index] = res.text;
    send({ index, text: res.text });
  }
  send({ done: true });
  if (outputs.length) await saveHistory({ source: paragraphs.join("\n"), translation: outputs.filter(Boolean).join("\n"), target });
}

// 原文に PFML3 の特殊トークン表記があるとプロンプトの区切りと誤認されるので崩しておく
const escape = (text) => text.replaceAll("<|plamo:", "< |plamo:");

function buildPrompt({ text, target, history, context }) {
  // 文体は日本語に訳すときだけ指定できる。対訳履歴の output にも同じ指定を付け、訳文の文体をそろえる
  const form = target === "ja" && ["polite", "plain"].includes(settings.form) ? `<|plamo:key|>form<|plamo:val|>${settings.form}` : "";
  const output = `<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>${target}${form}<|plamo:msg|>`;
  let prompt = "<|plamo:tag|>dataset<|plamo:msg|>translation";
  if (context) prompt += `<|plamo:tag|>context<|plamo:msg|>${escape(context)}`;
  for (const [src, dst] of history) prompt += `<|plamo:tag|>input<|plamo:msg|>${escape(src)}${output}${escape(dst)}`;
  return prompt + `<|plamo:tag|>input<|plamo:msg|>${escape(text)}${output}`;
}

const maxTokensFor = (text) => Math.min(2048, Math.ceil(text.length * 1.5) + 64);

class EngineError extends Error {
  constructor(message, fatal) {
    super(message);
    this.fatal = fatal;
  }
}

const partialHandlers = new Map();
let streamSeq = 0;

async function completeInBrowser(request, model) {
  const streamId = request.onPartial ? ++streamSeq : null;
  if (streamId != null) partialHandlers.set(streamId, request.onPartial);
  try {
    const res = await callOffscreen({
      type: "complete",
      model,
      prompt: buildPrompt(request),
      maxTokens: maxTokensFor(request.text),
      streamId,
    });
    if (res?.error) throw new EngineError(res.error, !!res.fatal);
    return res.text;
  } finally {
    partialHandlers.delete(streamId);
  }
}

// ブラウザ内のモデルは同時に 1 件しか生成できないので 1 件ずつ送る
const queue = [];
let browserBusy = false;
const waitingTabs = new Map();

function enqueue(tabId, request, urgent = false) {
  waitingTabs.set(tabId, (waitingTabs.get(tabId) || 0) + 1);
  return new Promise((resolve) => {
    const done = (result) => {
      const left = (waitingTabs.get(tabId) || 1) - 1;
      if (left) waitingTabs.set(tabId, left);
      else waitingTabs.delete(tabId);
      resolve(result);
    };
    queue[urgent ? "unshift" : "push"]({ tabId, request, urgent, resolve: done });
    settingsLoaded.then(pump);
  });
}

// 選択範囲の翻訳、表示中のタブ、その他のタブの順に取り出す
function takeNext(activeTabId) {
  let index = queue.findIndex((item) => item.urgent);
  if (index < 0) index = queue.findIndex((item) => item.tabId === activeTabId);
  return queue.splice(Math.max(index, 0), 1)[0];
}

async function pump() {
  if (browserBusy || !queue.length) return;
  browserBusy = true;
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const item = takeNext(active?.id);
  if (!item) {
    // タブを調べている間に、順番待ちがすべて取り消された
    browserBusy = false;
    return;
  }
  completeInBrowser(item.request, settings.engine)
    .then(
      (text) => item.resolve({ text }),
      (e) => item.resolve({ error: String(e.message || e), fatal: e instanceof EngineError && e.fatal })
    )
    .finally(() => {
      browserBusy = false;
      pump();
    });
}

function cancelQueued(tabId) {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].tabId === tabId) queue.splice(i, 1)[0].resolve({ cancelled: true });
  }
}

function relayProgress({ model, loaded, total }) {
  for (const tabId of waitingTabs.keys()) {
    chrome.tabs.sendMessage(tabId, { type: "plamo:engine-progress", model, loaded, total }).catch(() => {});
  }
}

let creatingOffscreen = null;
let offscreenReadyResolve = null;

async function ensureOffscreen() {
  // hasDocument() は読み込みの途中でも true になるので、作成中なら準備が終わるまで待つ
  const exists = await chrome.offscreen.hasDocument();
  if (!exists && !creatingOffscreen) {
    creatingOffscreen = (async () => {
      const ready = new Promise((resolve) => {
        offscreenReadyResolve = resolve;
        setTimeout(resolve, 15000);
      });
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS"],
        justification: "翻訳モデルをブラウザ内で動かすため",
      });
      await ready;
    })().finally(() => (creatingOffscreen = null));
  }
  await creatingOffscreen;
}

async function callOffscreen(message) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: "offscreen", ...message });
}

async function engineStatus() {
  await settingsLoaded;
  const base = { engine: settings.engine };
  try {
    return { ...base, ...(await callOffscreen({ type: "status" })) };
  } catch (e) {
    return { ...base, error: String(e.message || e) };
  }
}

async function loadHistory() {
  const { history = [] } = await chrome.storage.local.get("history");
  return history;
}

async function saveHistory(entry) {
  if (!settings.saveHistory) return;
  const history = await loadHistory();
  const rest = history.filter((h) => !(h.source === entry.source && h.target === entry.target));
  await chrome.storage.local.set({ history: [{ ...entry, time: Date.now() }, ...rest].slice(0, HISTORY_MAX) });
}

// フォルダを新しい版に置き換えて使うときは、置き換えるたびに build.json が変わる。展開した拡張は古いコードのまま動き続けるので、変わったら読み込み直す。
// 起動時の値は、service worker が止まっても残り、読み込み直すと消える storage.session に覚える
const RELOAD_ALARM = "self-reload";

async function readBuild() {
  try {
    const res = await fetch(chrome.runtime.getURL("build.json"), { cache: "no-store" });
    const { build } = res.ok ? await res.json() : {};
    return typeof build === "string" ? build : null;
  } catch {
    return null;
  }
}

async function checkBuild() {
  const onDisk = await readBuild();
  if (onDisk == null) return;
  const { startedBuild } = await chrome.storage.session.get("startedBuild");
  if (startedBuild == null) {
    await chrome.storage.session.set({ startedBuild: onDisk });
    return;
  }
  // 読み込み直すと offscreen document が閉じ、翻訳とモデルのダウンロードが途中で切れるので、終わるまで待つ
  if (onDisk !== startedBuild && !browserBusy && !queue.length) chrome.runtime.reload();
}

chrome.alarms.onAlarm.addListener((alarm) => alarm.name === RELOAD_ALARM && checkBuild());
// clone したフォルダを直接読み込んだときは build.json が無いので、読みに行かない
readBuild().then((build) =>
  build == null
    ? chrome.alarms.clear(RELOAD_ALARM)
    : checkBuild().then(() => chrome.alarms.create(RELOAD_ALARM, { periodInMinutes: 1 }))
);
