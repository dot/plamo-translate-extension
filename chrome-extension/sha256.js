// crypto.subtle.digest は分割して渡せず、2B モデル（1.8GB）を丸ごとメモリに載せることになるため使わない
const K = new Int32Array(64);
const INIT = new Int32Array(8);
{
  const frac = (x) => ((x - Math.floor(x)) * 0x100000000) | 0;
  let n = 0;
  for (let p = 2; n < 64; p++) {
    let prime = true;
    for (let d = 2; d * d <= p; d++) if (p % d === 0) prime = false;
    if (!prime) continue;
    if (n < 8) INIT[n] = frac(Math.sqrt(p));
    K[n++] = frac(Math.cbrt(p));
  }
}

function compress(h, w, view, offset) {
  for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4);
  for (let i = 16; i < 64; i++) {
    const x = w[i - 15];
    const y = w[i - 2];
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
  }
  let [a, b, c, d, e, f, g, k] = h;
  for (let i = 0; i < 64; i++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (k + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    k = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  h[0] += a;
  h[1] += b;
  h[2] += c;
  h[3] += d;
  h[4] += e;
  h[5] += f;
  h[6] += g;
  h[7] += k;
}

const YIELD_INTERVAL_MS = 5000;

export async function sha256Hex(blob) {
  const h = INIT.slice();
  const w = new Int32Array(64);
  const rest = new Uint8Array(128);
  const restView = new DataView(rest.buffer);
  let restLength = 0;
  let total = 0;
  const reader = blob.stream().getReader();
  let yieldedAt = performance.now();
  for (;;) {
    // read() を待つだけではタイマーが動けず、service worker を生かす信号も止まる。
    // 背景ではタイマーが 1 秒単位に遅れることがあるので、データ量でなく時間で区切って譲る回数を抑える
    if (performance.now() - yieldedAt > YIELD_INTERVAL_MS) {
      await new Promise((resolve) => setTimeout(resolve));
      yieldedAt = performance.now();
    }
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    let pos = 0;
    if (restLength) {
      pos = Math.min(64 - restLength, value.length);
      rest.set(value.subarray(0, pos), restLength);
      restLength += pos;
      if (restLength < 64) continue;
      compress(h, w, restView, 0);
      restLength = 0;
    }
    const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
    for (; pos + 64 <= value.length; pos += 64) compress(h, w, view, pos);
    rest.set(value.subarray(pos));
    restLength = value.length - pos;
  }
  const end = restLength < 56 ? 64 : 128;
  rest.fill(0, restLength, end);
  rest[restLength] = 0x80;
  restView.setUint32(end - 8, Math.floor(total / 0x20000000));
  restView.setUint32(end - 4, (total * 8) % 0x100000000);
  for (let offset = 0; offset < end; offset += 64) compress(h, w, restView, offset);
  return Array.from(h, (x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}
