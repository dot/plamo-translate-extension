import { sha256Hex } from "./sha256.js";
import { CacheManager, Wllama } from "./vendor/wllama/index.js";

// main は後から差し替わるので、コミットと中身のハッシュを固定する
const MODELS = {
  "browser-0.8b": {
    url: "https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF/resolve/7de4409f84a9d70e3a5e87b81e84883d49f77b58/plamo-3-translate-0.8b-Q4_K_M.gguf",
    sha256: "70891ec70dc7ab4205745a38307867c2881b99239f20327927633abfe4bc9ec6",
  },
  "browser-2b": {
    url: "https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF/resolve/caf0267797e8a4ae418e7d8c480746be2ea6040c/plamo-3-translate-2b-Q4_K_M.gguf",
    sha256: "1ffd9073afcc70e35ccc942428aa2b73d7aa2b9ea779bf504b775369e0276c13",
  },
};
const STOP = ["<|plamo:tag|>", "<|plamo:bos|>"];
const INFERENCE_TIMEOUT_MS = 60 * 1000;
const MAX_CONSECUTIVE_TIMEOUTS = 3;
const IDLE_UNLOAD_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 10 * 1000;
const quietLogger = { debug() {}, log() {}, warn() {}, error: (...a) => console.error(...a) };

let wllama = null;
let loadedModel = null;
let loading = null;
let chain = Promise.resolve();
let timeouts = 0;
let active = 0;
let heartbeat = null;
let idleTimer = null;

const newWllama = () =>
  new Wllama({ default: chrome.runtime.getURL("vendor/wllama/wasm/wllama.wasm") }, { logger: quietLogger });

function report(model, loaded, total) {
  chrome.runtime.sendMessage({ type: "engine:progress", model, loaded, total }).catch(() => {});
}

// wllama は取得したファイルの中身を照合しない。毎回計算すると起動が遅くなるので、同じファイルなら照合済みとみなす
async function verify(model, cached, blobs) {
  const { url, sha256 } = MODELS[model];
  const mark = JSON.stringify([sha256, ...blobs.map((b) => [b.size, b.lastModified])]);
  if (localStorage.getItem(url) === mark) return;
  if (blobs.length !== 1 || (await sha256Hex(blobs[0])) !== sha256) {
    await cached.remove();
    throw new Error("翻訳モデルのハッシュが一致しないため、使わずに削除しました");
  }
  localStorage.setItem(url, mark);
}

async function ensureModel(model) {
  if (!MODELS[model]) throw new Error(`不明なモデルです: ${model}`);
  if (loadedModel === model) return;
  if (loading?.model === model) return loading.promise;
  const promise = (async () => {
    if (wllama) await wllama.exit().catch(() => {});
    wllama = null;
    loadedModel = null;
    const w = newWllama();
    // 2 回目以降はブラウザ内（OPFS）に保存したモデルを読むので、ダウンロードは初回だけになる
    const cached = await w.modelManager.getModelOrDownload(
      { url: MODELS[model].url },
      { progressCallback: ({ loaded, total }) => report(model, loaded, total) }
    );
    const blobs = await cached.open();
    await verify(model, cached, blobs);
    await w.loadModel(blobs, { n_ctx: 4096 });
    wllama = w;
    loadedModel = model;
  })();
  loading = { model, promise };
  try {
    await promise;
  } finally {
    if (loading?.promise === promise) loading = null;
  }
}

// wllama は 1 つのモデルで同時に 1 件しか生成できないので、要求を順番に処理する
function serialize(task) {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

class FatalError extends Error {}
class InferenceTimeout extends Error {}

async function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new InferenceTimeout("翻訳が60秒以内に終わらなかったため中断しました")), INFERENCE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const PARTIAL_INTERVAL_MS = 50;
const stripStop = (text) => text.replace(/<\|plamo:(tag|bos)\|>[\s\S]*$/, "");

async function complete({ model, prompt, maxTokens, streamId }) {
  try {
    await ensureModel(model);
  } catch (e) {
    // モデルを用意できないと以降の段落もすべて失敗するので、呼び出し側でページ翻訳を止められるよう区別する
    throw new FatalError(errorText(e));
  }
  let text = "";
  let timer = null;
  let lastSent = 0;
  // 1 トークンごとに送るとメッセージの中継が詰まるので、50ms ごとにまとめて送る
  const flush = () => {
    timer = null;
    lastSent = performance.now();
    chrome.runtime.sendMessage({ type: "engine:partial", streamId, text: stripStop(text) }).catch(() => {});
  };
  try {
    await withTimeout(wllama.createCompletion({
      prompt,
      max_tokens: maxTokens,
      temperature: 0,
      stop: STOP,
      stream: true,
      onData: (chunk) => {
        text += chunk.choices?.[0]?.text ?? "";
        if (streamId != null && !timer) {
          timer = setTimeout(flush, Math.max(0, PARTIAL_INTERVAL_MS - (performance.now() - lastSent)));
        }
      },
    }));
    timeouts = 0;
    clearTimeout(timer);
    return stripStop(text).trim();
  } catch (e) {
    clearTimeout(timer);
    // WebAssembly 側が異常終了するか応答しなくなると以降の呼び出しもすべて失敗するので、次の要求でモデルを読み込み直す
    await wllama?.exit().catch(() => {});
    wllama = null;
    loadedModel = null;
    if (e instanceof InferenceTimeout && ++timeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
      timeouts = 0;
      throw new FatalError(`${e.message}（${MAX_CONSECUTIVE_TIMEOUTS}回続いたため翻訳を止めました）`);
    }
    throw e;
  }
}

async function status() {
  const entries = await new CacheManager().list().catch(() => []);
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  return {
    loadedModel,
    webgpu: !!adapter,
    cached: Object.fromEntries(
      Object.entries(MODELS).map(([key, { url }]) => [key, entries.some((e) => e.metadata?.originalURL === url)])
    ),
    cacheBytes: entries.reduce((sum, e) => sum + (e.size || 0), 0),
  };
}

async function unload() {
  if (wllama) await wllama.exit().catch(() => {});
  wllama = null;
  loadedModel = null;
}

async function deleteModels() {
  await serialize(async () => {
    await unload();
    await new CacheManager().clear();
  });
}

const errorText = (e) => {
  const m = String(e?.message || e);
  if (/fetch|network|Failed to fetch|HTTP/i.test(m)) return `モデルをダウンロードできません（${m}）`;
  return m;
};

// service worker は 30 秒イベントがないと止められることがある。止まると処理中の翻訳の返事が失われるので、終わるまで信号を送る
function begin() {
  clearTimeout(idleTimer);
  if (active++ === 0) {
    heartbeat = setInterval(() => chrome.runtime.sendMessage({ type: "engine:heartbeat" }).catch(() => {}), HEARTBEAT_MS);
  }
}

function end() {
  if (--active > 0) return;
  clearInterval(heartbeat);
  // 載せたままだと 2B で約 5GB を使い続ける
  idleTimer = setTimeout(() => serialize(unload), IDLE_UNLOAD_MS);
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.target !== "offscreen") return false;
  const handlers = {
    complete: () => serialize(() => complete(msg)).then((text) => ({ text })),
    status: () => status(),
    "delete-models": () => deleteModels().then(() => ({ ok: true })),
  };
  const handler = handlers[msg.type];
  if (!handler) return false;
  begin();
  handler()
    .then(reply, (e) =>
      reply(e instanceof FatalError ? { error: e.message, fatal: true } : { error: errorText(e), fatal: false })
    )
    .finally(end);
  return true;
});

chrome.runtime.sendMessage({ type: "engine:ready" }).catch(() => {});
