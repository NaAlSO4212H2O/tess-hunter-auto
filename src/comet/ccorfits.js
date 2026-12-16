// SOLAR-1/CCOR-2 の元データ（L1A FITS、2048×1920）を読み、彗星さがし用の 1024×1024・8bit 画像に直す。
// 配信JPEGは縮小され、暗い部分が切り捨てられていて、報告された彗星の大半が写っていないため、元データを使う（2026-12 に実測で確認）
const zlib = require("zlib");
const SIZE = 1024, BIN = 2; // 出力の1画素 = 元データの2画素
const OFFSET = 100, SIGMA = 6; // 出力の明るさ: 背景を100、ふだんのばらつき（1σ）を6にそろえる。データのない画素は0

function header(buf, at) {
  const h = {};
  for (let p = at; p + 80 <= buf.length; p += 80) {
    const c = buf.toString("latin1", p, p + 80), k = c.slice(0, 8).trim();
    if (k === "END") return { h, next: Math.ceil((p + 80) / 2880) * 2880 };
    if (c[8] !== "=") continue;
    const m = /^\s*(?:'((?:[^']|'')*)'|([^/]*))/.exec(c.slice(10)), v = m[1] != null ? m[1].trimEnd() : m[2].trim();
    h[k] = m[1] == null && v !== "" && Number.isFinite(+v) ? +v : v;
  }
  throw new Error("FITSのヘッダーが途中で切れている");
}

// 圧縮画像（GZIP_1、1行ごと）を Float32Array に戻す。行はFITSの並び（下から上）のまま
function decode(buf) {
  let { h, next } = header(buf, 0);
  if (h.NAXIS) throw new Error("予想と違うFITS（最初の部分に画像がある）");
  ({ h, next } = header(buf, next));
  const W = h.ZNAXIS1, H = h.ZNAXIS2;
  if (h.ZCMPTYPE !== "GZIP_1" || h.ZBITPIX !== -32 || h.ZTILE1 !== W || h.ZTILE2 !== 1 || h.NAXIS2 !== H) throw new Error(`対応していない圧縮形式（${h.ZCMPTYPE}）`);
  const size = { P: 8, Q: 16, D: 8, E: 4, J: 4 }, col = {};
  for (let i = 1, off = 0; i <= h.TFIELDS; i++) { const m = /^(\d*)([A-Z])/.exec(h["TFORM" + i]); if (!size[m[2]]) throw new Error("対応していない列 " + m[2]); col[h["TTYPE" + i]] = { off, t: m[2] }; off += size[m[2]] * (m[1] === "" ? 1 : +m[1]); }
  const heap = next + (h.THEAP || h.NAXIS1 * h.NAXIS2), out = new Float32Array(W * H);
  const blob = (c, row) => { if (!c) return null; if (c.t !== "P") throw new Error("対応していない列 " + c.t); const n = buf.readInt32BE(row + c.off), o = buf.readInt32BE(row + c.off + 4); if (heap + o + n > buf.length) throw new Error("データが途中で切れている"); return n ? zlib.gunzipSync(buf.subarray(heap + o, heap + o + n)) : null; };
  for (let y = 0; y < H; y++) {
    const row = next + y * h.NAXIS1, q = blob(col.COMPRESSED_DATA, row), f = q ? null : blob(col.GZIP_COMPRESSED_DATA, row);
    if (f) { for (let x = 0; x < W; x++) out[y * W + x] = f.readFloatBE(4 * x); continue; }
    if (!q) throw new Error("空の行がある");
    if (!col.ZSCALE) { for (let x = 0; x < W; x++) out[y * W + x] = q.readFloatBE(4 * x); continue; }
    if (h.ZQUANTIZ && h.ZQUANTIZ !== "NO_DITHER") throw new Error("対応していない量子化 " + h.ZQUANTIZ);
    const s = buf.readDoubleBE(row + col.ZSCALE.off), z = buf.readDoubleBE(row + col.ZZERO.off), by = q.length / W;
    for (let x = 0; x < W; x++) { const v = by === 4 ? q.readInt32BE(4 * x) : by === 2 ? q.readInt16BE(2 * x) : q[x]; out[y * W + x] = v === -2147483647 || v === -2147483648 ? NaN : v * s + z; }
  }
  return { h, W, H, data: out };
}

// 太陽の北と黄道の北のなす角［ラジアン］。この分だけ回すと、恒星が真横（左→右）に動く
function eclipticTilt(time) {
  const d = (time - Date.UTC(2000, 0, 1, 12)) / 864e5, R = Math.PI / 180, g = (357.528 + 0.9856003 * d) * R;
  const lam = 280.46 + 0.9856474 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g), node = 75.76 + 0.01397 * d / 365.25;
  return Math.atan(-Math.cos((lam - node) * R) * Math.tan(7.25 * R));
}

// 出力画像の画素 → 元データの画素（どちらも左上が0,0）。太陽の中心を(512,512)に置く
function geometry(h, time) {
  const c1 = h.CDELT1, c2 = h.CDELT2, a = h.PC1_1, b = h.PC1_2, c = h.PC2_1, d = h.PC2_2 ?? a, N2 = h.ZNAXIS2;
  for (const v of [c1, c2, a, b, c, d, h.CRPIX1, h.CRPIX2, h.CRVAL1, h.CRVAL2]) if (!Number.isFinite(v)) throw new Error("位置の情報が足りない");
  const t = eclipticTilt(time), co = Math.cos(t), si = Math.sin(t), s = BIN * Math.abs(c1), det = a * d - b * c;
  const at = (X, Y) => { // X右・Y下（黄道の北が上）→ 太陽の北が上の (西, 北) → FITSの画素 → 左上が0の画素
    const x = X - SIZE / 2, y = Y - SIZE / 2, west = (x * co - y * si) * s - h.CRVAL1, north = -(x * si + y * co) * s - h.CRVAL2;
    const u = west / c1, v = north / c2;
    return [h.CRPIX1 + (d * u - b * v) / det - 1, N2 - (h.CRPIX2 + (-c * u + a * v) / det)];
  };
  const [x0, y0] = at(0, 0), [x1, y1] = at(1, 0), [x2, y2] = at(0, 1);
  return [x0, x1 - x0, x2 - x0, y0, y1 - y0, y2 - y0]; // 元x = m0 + m1*X + m2*Y、元y = m3 + m4*X + m5*Y
}
const toNative = (m, x, y) => [m[0] + m[1] * x + m[2] * y, m[3] + m[4] * x + m[5] * y];

const mid = (a) => { a.sort(); const n = a.length; return n ? a[n >> 1] : NaN; };
function render(buf, time) {
  const { h, W, H, data } = decode(buf), m = geometry(h, time), img = new Float32Array(SIZE * SIZE).fill(NaN);
  const px = (x, y) => { // 1次補間。0はデータのない画素（遮光板・視野の外）
    const x0 = Math.floor(x), y0 = Math.floor(y); if (x0 < 0 || y0 < 0 || x0 + 1 >= W || y0 + 1 >= H) return NaN;
    const r0 = (H - 1 - y0) * W + x0, r1 = r0 - W, fx = x - x0, fy = y - y0, p = data[r0], q = data[r0 + 1], r = data[r1], t = data[r1 + 1];
    return p && q && r && t ? (p * (1 - fx) + q * fx) * (1 - fy) + (r * (1 - fx) + t * fx) * fy : NaN;
  };
  for (let Y = 0; Y < SIZE; Y++) for (let X = 0; X < SIZE; X++) {
    let s = 0; for (const dy of [-0.25, 0.25]) for (const dx of [-0.25, 0.25]) { const [x, y] = toNative(m, X + dx, Y + dy); s += px(x, y); }
    img[Y * SIZE + X] = s / 4;
  }
  // 大きな明るさのむら（コロナ）を引く: 16画素の区画の中央値を、なめらかにつないだもの
  const T = 16, n = SIZE / T, g = new Float32Array(n * n), v = new Float32Array(T * T);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { let k = 0; for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) { const q = img[(j * T + y) * SIZE + i * T + x]; if (Number.isFinite(q)) v[k++] = q; } g[j * n + i] = k > 20 ? mid(v.subarray(0, k)) : NaN; }
  const res = new Float32Array(SIZE * SIZE).fill(NaN), rings = Array.from({ length: 64 }, () => []);
  const ring = (X, Y) => Math.min(63, Math.hypot(X - SIZE / 2, Y - SIZE / 2) / 12 | 0);
  for (let Y = 0; Y < SIZE; Y++) for (let X = 0; X < SIZE; X++) {
    const q = img[Y * SIZE + X]; if (!Number.isFinite(q)) continue;
    const fx = (X + 0.5) / T - 0.5, fy = (Y + 0.5) / T - 0.5, i0 = Math.floor(fx), j0 = Math.floor(fy); let w = 0, s = 0;
    for (let j = j0; j <= j0 + 1; j++) for (let i = i0; i <= i0 + 1; i++) { if (i < 0 || j < 0 || i >= n || j >= n) continue; const b = g[j * n + i], k = (1 - Math.abs(fx - i)) * (1 - Math.abs(fy - j)); if (Number.isFinite(b)) { w += k; s += k * b; } }
    if (w < 0.2) continue;
    const d = res[Y * SIZE + X] = q - s / w; if ((X + Y) % 3 === 0) rings[ring(X, Y)].push(Math.abs(d));
  }
  // 太陽からの距離ごとに、ふだんのばらつきで割ってそろえる
  const sig = rings.map((r) => (r.length > 50 ? 1.4826 * mid(Float32Array.from(r)) : NaN)), out = new Uint8Array(SIZE * SIZE);
  let ok = 0;
  for (let Y = 0; Y < SIZE; Y++) for (let X = 0; X < SIZE; X++) { const d = res[Y * SIZE + X], s = sig[ring(X, Y)]; if (Number.isFinite(d) && s > 0) { out[Y * SIZE + X] = Math.max(1, Math.min(255, Math.round(OFFSET + SIGMA * d / s))); ok++; } }
  if (ok < 0.3 * SIZE * SIZE) throw new Error("写っている範囲が狭すぎる");
  return { data: out, map: m };
}
module.exports = { decode, geometry, eclipticTilt, toNative, render, SIZE };
