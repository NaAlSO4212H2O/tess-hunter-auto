// 全面画像（FFI）からの測光
// 2分間隔のデータがあるのは一部のセクターだけで、残りは全面画像（200秒〜30分間隔）にしか写っていない。
// 候補の星のまわりを MAST の TESScut で切り出し、自分で明るさを測って、同じ減光があるか確かめる。
//   1. ターゲットを中心に半径1.5画素の明るさを合計する
//   2. まわりの画素に共通する変動（迷光・衛星のぶれ）を、主成分6つと2次式で取り除く
// FITS・BLS・DEEP・NET を先に読み込んでおくこと。
(function (root) {
  const B = () => root.BLS || globalThis.BLS, F = () => root.FITS || globalThis.FITS, D = () => root.DEEP || globalThis.DEEP;
  const CUT = "https://mast.stsci.edu/tesscut/api/v0.1/", SIZE = 11, R_AP = 1.5, R_GAP = 2.7, NPC = 6, MAX_SECTORS = 5;

  async function get(url, ms, onBytes) {
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const b = await r.arrayBuffer(); if (onBytes) onBytes(b.byteLength);
        return b;
      } catch (e) { if (i >= 2) throw e; await new Promise((x) => setTimeout(x, 5000 * (i + 1))); }
    }
  }
  // この位置が写っているセクターの一覧
  async function sectorList(ra, dec) {
    const j = JSON.parse(new TextDecoder().decode(await get(`${CUT}sector?ra=${ra.toFixed(6)}&dec=${dec.toFixed(6)}`, 60000)));
    if (!Array.isArray(j.results)) throw new Error("セクター一覧の形式が違う");
    return [...new Set(j.results.map((x) => parseInt(x.sector, 10)).filter((s) => s > 0 && s < 1000))].sort((a, b) => b - a);
  }
  // ZIP の中の最初のファイルを取り出す（TESScut は圧縮なしで入れている。圧縮ありにも備える）
  async function unzip(buf) {
    const v = new DataView(buf), n = buf.byteLength;
    let e = n - 22; while (e >= 0 && e > n - 70000 && v.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0 || v.getUint32(e, true) !== 0x06054b50) throw new Error("切り出しファイルが壊れている");
    const c = v.getUint32(e + 16, true);
    if (v.getUint32(c, true) !== 0x02014b50) throw new Error("切り出しファイルが壊れている");
    const method = v.getUint16(c + 10, true), size = v.getUint32(c + 20, true), h = v.getUint32(c + 42, true);
    const at = h + 30 + v.getUint16(h + 26, true) + v.getUint16(h + 28, true), body = buf.slice(at, at + size);
    if (method === 0) return body;
    if (method !== 8) throw new Error("未対応の圧縮形式");
    return new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
  }
  // 赤経・赤緯 → 切り出し画像の画素（0始まり）。接平面の投影だけの簡単なWCS
  function pixelOf(h, ra, dec) {
    const r = Math.PI / 180, d0 = h.CRVAL2 * r, d = dec * r, a = (ra - h.CRVAL1) * r;
    const k = Math.sin(d0) * Math.sin(d) + Math.cos(d0) * Math.cos(d) * Math.cos(a);
    const x = Math.cos(d) * Math.sin(a) / k / r, y = (Math.cos(d0) * Math.sin(d) - Math.sin(d0) * Math.cos(d) * Math.cos(a)) / k / r;
    const c1 = h.CDELT1 != null ? h.CDELT1 : 1, c2 = h.CDELT2 != null ? h.CDELT2 : 1, pc = (i, j) => (h[`PC${i}_${j}`] != null ? h[`PC${i}_${j}`] : i === j ? 1 : 0);
    const m11 = c1 * pc(1, 1), m12 = c1 * pc(1, 2), m21 = c2 * pc(2, 1), m22 = c2 * pc(2, 2), det = m11 * m22 - m12 * m21;
    return { x: h.CRPIX1 - 1 + (m22 * x - m12 * y) / det, y: h.CRPIX2 - 1 + (m11 * y - m21 * x) / det };
  }

  // 対称行列の大きい固有ベクトルを nv 本（直交反復）
  function topVectors(C, m, nv) {
    let V = Array.from({ length: nv }, (_, i) => Float64Array.from({ length: m }, (_, k) => Math.sin((i + 1) * (k + 1) * 1.7) + (k % nv === i ? 1 : 0)));
    for (let it = 0; it < 60; it++) {
      V = V.map((v) => { const o = new Float64Array(m); for (let a = 0; a < m; a++) { let s = 0; for (let b = 0; b < m; b++) s += C[a * m + b] * v[b]; o[a] = s; } return o; });
      for (let i = 0; i < nv; i++) {
        for (let j = 0; j < i; j++) { let s = 0; for (let k = 0; k < m; k++) s += V[i][k] * V[j][k]; for (let k = 0; k < m; k++) V[i][k] -= s * V[j][k]; }
        const n = Math.hypot(...V[i]) || 1; for (let k = 0; k < m; k++) V[i][k] /= n;
      }
    }
    return V;
  }
  function solve(rows, y, use) { // 最小二乗
    const m = rows[0].length, A = Array.from({ length: m }, () => new Float64Array(m + 1));
    for (let i = 0; i < y.length; i++) if (use[i]) for (let a = 0; a < m; a++) { for (let b = 0; b < m; b++) A[a][b] += rows[i][a] * rows[i][b]; A[a][m] += rows[i][a] * y[i]; }
    for (let c = 0; c < m; c++) {
      let p = c; for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]]; if (Math.abs(A[c][c]) < 1e-12) continue;
      for (let r = 0; r < m; r++) if (r !== c) { const k = A[r][c] / A[c][c]; for (let q = c; q <= m; q++) A[r][q] -= k * A[c][q]; }
    }
    return A.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[m] / row[i]));
  }

  // 切り出し画像から光度曲線を作る。cut: { time, quality, flux, nx, ny }、pix: ターゲットの画素
  function photometry(cut, pix) {
    const { time, quality, flux, nx, ny } = cut, np = nx * ny, bins = new Map();
    if (pix.x < 1.5 || pix.y < 1.5 || pix.x > nx - 2.5 || pix.y > ny - 2.5) throw new Error("星が画像の端にある");
    for (let r = 0; r < time.length; r++) { // 10分ごとに平均する
      if (!isFinite(time[r]) || quality[r] !== 0) continue;
      let ok = true, any = false;
      for (let k = 0; k < np; k++) { const v = flux[r * np + k]; if (!isFinite(v)) { ok = false; break; } if (v !== 0) any = true; }
      if (!ok || !any) continue; // 検出器の外は、すべて0で埋められている
      const b = Math.floor(time[r] * 144), g = bins.get(b) || { t: 0, n: 0, v: new Float64Array(np) };
      g.t += time[r]; g.n++; for (let k = 0; k < np; k++) g.v[k] += flux[r * np + k]; bins.set(b, g);
    }
    const g = [...bins.entries()].sort((a, b) => a[0] - b[0]).map(([, x]) => ({ t: x.t / x.n, v: x.v.map((v) => v / x.n) }));
    if (g.length < 200) throw new Error("有効なデータ点が少なすぎます");
    const med = Float64Array.from({ length: np }, (_, k) => B().median(g.map((x) => x.v[k]))), sky = [...med].sort((a, b) => a - b)[Math.floor(np * 0.1)];
    const ap = [], out = [];
    for (let k = 0; k < np; k++) { const d = Math.hypot(k % nx - pix.x, ((k / nx) | 0) - pix.y); if (d < R_AP) ap.push(k); else if (d > R_GAP) out.push(k); }
    const net = ap.reduce((a, k) => a + med[k] - sky, 0);
    if (!(net > 0)) throw new Error("星が写っていない");
    // 明るい星の画素ほど変動も大きいので、画素ごとにばらつきでそろえる
    const t = [], f = [];
    for (let a = 0; a < g.length;) {
      let b = a + 1; while (b < g.length && g[b].t - g[b - 1].t < 0.3) b++;
      const seg = g.slice(a, b), n = seg.length; a = b;
      if (n < 60 || seg[n - 1].t - seg[0].t < 2) continue;
      const m = out.length, X = out.map((k) => { const c = Float64Array.from(seg, (x) => x.v[k]); let u = 0; for (const v of c) u += v; u /= n; let s = 0; for (const v of c) s += (v - u) ** 2; s = Math.sqrt(s / n) || 1; return c.map((v) => (v - u) / s); });
      const C = new Float64Array(m * m);
      for (let i = 0; i < m; i++) for (let j = i; j < m; j++) { let s = 0; for (let r = 0; r < n; r++) s += X[i][r] * X[j][r]; C[i * m + j] = C[j * m + i] = s / n; }
      const V = topVectors(C, m, Math.min(NPC, m)), y = Float64Array.from(seg, (x) => { let s = 0; for (const k of ap) s += x.v[k]; return s / net; });
      const pcs = V.map((v) => { const o = new Float64Array(n); for (let r = 0; r < n; r++) { let s = 0; for (let i = 0; i < m; i++) s += v[i] * X[i][r]; o[r] = s; } const q = Math.sqrt(o.reduce((p, w) => p + w * w, 0) / n) || 1; return o.map((w) => w / q); });
      const rows = Array.from({ length: n }, (_, r) => { const x = 2 * r / (n - 1) - 1; return [1, x, x * x, ...pcs.map((p) => p[r])]; });
      let use = new Uint8Array(n).fill(1), res = y;
      for (let pass = 0; pass < 4; pass++) { // 大きく外れた点（減光も含む）は当てはめに使わない
        const c = solve(rows, y, use); res = y.map((v, i) => v - rows[i].reduce((s, q, j) => s + q * c[j], 0));
        const sg = B().mad(res); use = Uint8Array.from(res, (v) => (Math.abs(v) < 3.5 * sg ? 1 : 0));
      }
      for (let i = 0; i < n; i++) if (seg[i].t - seg[0].t > 0.15 && seg[n - 1].t - seg[i].t > 0.15) { t.push(seg[i].t); f.push(1 + res[i]); }
    }
    if (t.length < 200) throw new Error("有効なデータ点が少なすぎます");
    return { t: Float64Array.from(t), f: Float64Array.from(f) };
  }

  // 1セクター分：発見時の周期の近く（±1%）だけを、位相は決めずに探す。上下を反転した光度曲線でも同じ探索をして、雑音だけで出る強さと比べる
  function checkCurve(lc, P, Dd) {
    const dt = B().detrend(lc.t, lc.f, Math.min(3, Math.max(1, 3 * Dd))), c = B().clipUpper(lc.t, dt.flux, 4);
    const find = (f) => { const b = B().bls(c.t, f, { pMin: P * 0.99, pMax: P * 1.01, durations: [Dd], nBins: 400, noCap: true }).best; return b.period ? { b, v: B().vet(c.t, f, b) } : null; };
    const x = find(c.f), inv = find(c.f.map((v) => 2 - v));
    if (!x) throw new Error("減光が見つからない");
    if (x.v.sigma > 0.03) throw new Error("この星は写っていない（検出器の外か、ほかの光に埋もれている）");
    const r = { period: x.b.period, t0: x.b.t0, depth: x.v.depth, snr: x.v.snr, nTransits: x.v.nTransits, sigma: x.v.sigma, invSnr: inv ? inv.v.snr : 0,
      each: x.v.perTransit.list.map((q) => Math.round(q.depth * 1e6)), dominated: x.v.perTransit.dominated };
    return { ...r, t: c.t, f: c.f };
  }
  // 同じ減光が出たと言えるか：十分に強く、反転したときの雑音よりはっきり強いこと。
  // 全面画像では混入の補正をしないので、暗い星ほど隣の星の光で浅く出る（既知の惑星で、本来の2割ほどになる例があった）。浅いだけでは落とさない
  const isSeen = (s, depth) => s.snr >= 7 && s.snr > s.invSnr + 2 && s.nTransits >= 2 && !s.dominated && s.depth > 0.15 * depth && s.depth < 2 * depth;
  // その深さの減光があれば見えるはずの雑音の小ささか
  const couldSee = (s, depth) => s.snr > 0 && s.depth > 0 && depth / (s.depth / s.snr) >= 8;

  // 2分データのないセクターをまとめて調べる。have: 2分データで調べたセクター、parts: その光度曲線
  async function check({ ra, dec, period, duration, depth, have, parts, onBytes }) {
    const all = await sectorList(ra, dec), todo = all.filter((s) => !have.includes(s)), sectors = [], errors = [], curves = [];
    for (const s of todo.slice(0, MAX_SECTORS)) { // 新しいセクターほど細かい間隔で撮られているので、新しい順
      try {
        const url = `${CUT}astrocut?ra=${ra.toFixed(6)}&dec=${dec.toFixed(6)}&y=${SIZE}&x=${SIZE}&units=px&sector=${s}`;
        const cut = F().readTessTpf(await unzip(await get(url, 180000, onBytes)));
        const { t, f, ...x } = checkCurve(photometry(cut, pixelOf(cut.apHeader, ra, dec)), period, duration);
        sectors.push({ sector: s, ...x, seen: isSeen(x, depth), able: couldSee(x, depth) }); curves.push({ t, f, sector: s });
      } catch (e) { errors.push(`セクター${s}: ${e.message}`); }
    }
    // 同じ減光が出たセクターだけを2分データと合わせて、周期を細かく決め直す（離れたセクターほど周期がよく決まる）
    const ok = curves.filter((c) => sectors.find((s) => s.sector === c.sector).seen);
    const combined = ok.length && parts.length ? D().combinedCheck([...parts, ...ok.map(({ t, f }) => ({ t, f }))], period, duration) : null;
    return { sectors, errors, skipped: Math.max(0, todo.length - MAX_SECTORS), combined };
  }
  const api = { check, sectorList, unzip, pixelOf, photometry, checkCurve, isSeen, MAX_SECTORS };
  if (typeof module !== "undefined") module.exports = api;
  else root.FFI = api;
})(typeof self !== "undefined" ? self : this);
