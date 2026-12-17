// 候補の詳しい確認（全セクター・差分画像）を、画面とは別のスレッドで行う（v1.4）
importScripts("net.js", "fits.js", "bls.js", "deep.js", "ffi.js");

const MAST = "https://mast.stsci.edu/api/v0/invoke?request=";

// v1.9: 通信の一時的な失敗は、5秒後と20秒後にやり直す。以前は1回の失敗でセクターや差分画像が抜けたまま「確認済み」になっていた
async function fetchR(url, ms) {
  for (let i = 0; ; i++) {
    let err;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
      if (!(res.status >= 500 || res.status === 429) || i >= 2) return res;
    } catch (e) { err = e; if (i >= 2) throw e; }
    await new Promise((r) => setTimeout(r, i ? 20000 : 5000));
  }
}
async function mast(req) {
  const res = await fetchR(MAST + encodeURIComponent(JSON.stringify(req)), 120000);
  if (!res.ok) throw new Error(`MASTの照会に失敗（HTTP ${res.status}）`);
  const j = await res.json();
  if (j.status && j.status !== "COMPLETE") throw new Error("MASTの照会が完了しませんでした: " + (j.msg || j.status));
  return j.data || [];
}
let bytes = 0; // この確認でダウンロードした量（夜通しモードの通信量の上限に使う）
// v1.8: Kepler の KOI 判定（ExoFOP の別名に KIC があれば、NASA Exoplanet Archive の KOI 表を照会）
async function koiCheck(tic) {
  const txt = await (await fetchR(`https://exofop.ipac.caltech.edu/tess/target.php?id=${tic}&json`, 60000)).text();
  let j; try { j = JSON.parse(txt); } catch (e) { throw new Error("ExoFOPの応答が読めません（空か形式違い）"); }
  const names = (j.basic_info && j.basic_info.star_names) || "";
  const m = /KIC\s*(\d+)/.exec(names);
  if (!m) return { kic: null, rows: [] };
  const q = `select kepoi_name,koi_disposition,koi_period,koi_depth,koi_fpflag_ss,koi_fpflag_co,koi_fpflag_ec,koi_comment from cumulative where kepid=${m[1]}`;
  const res = await fetchR("https://exoplanetarchive.ipac.caltech.edu/TAP/sync?format=json&query=" + encodeURIComponent(q), 60000);
  if (!res.ok) throw new Error("KOI表の照会に失敗（HTTP " + res.status + "）");
  return { kic: m[1], rows: await res.json() };
}
// v1.8: ターゲットのまわりの星を TESS 入力カタログ（TIC）で調べる。2画素（42秒角）以内はすべて、
// 3分角以内は、ターゲットより1等暗い星までを残す（明るい星は離れていても光が漏れ込む。例：TIC 250985987 の73″先に4倍明るい星）
const NEAR_WIDE = 180;
async function nearStars(tic, ra, dec) {
  const req = { service: "Mast.Catalogs.Tic.Cone", format: "json", params: { ra, dec, radius: NEAR_WIDE / 3600 }, columns: "ID,Tmag,dstArcSec" };
  const rows = await mast(req);
  const list = rows.map((r) => ({ id: String(r.ID), tmag: r.Tmag == null ? NaN : +r.Tmag, sep: +r.dstArcSec })).filter((r) => isFinite(r.tmag));
  const tgt = list.find((r) => r.id === String(tic));
  return list.filter((r) => r.sep <= 42 || (tgt && r.tmag <= tgt.tmag + 1));
}

const addBytes = (n) => { bytes += n; };
async function download(uri) {
  for (let i = 0; ; i++) { // 保管庫もMASTもだめなら、5秒後にもう1回だけ
    try { return await NET.getFile(uri, 300000, addBytes); }
    catch (e) { if (i >= 1 || !e.net) throw e; await new Promise((r) => setTimeout(r, 5000)); }
  }
}
// 何件かずつ並行して進める（結果は元の順番）
async function parallel(list, n, fn) {
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); } }));
  return out;
}
// v2.1: ピクセルデータは、減光の前後の行だけを取り寄せる。うまくいかなければ、これまでどおり全体を取り寄せる
async function diffFrom(uri, lc, P, t0, D) {
  if (lc && lc.time) {
    let part = null;
    try { part = await NET.getTpfRows(uri, DEEP.diffRows(lc.time, lc.quality, P, t0, D, lc.snr), lc.time.length, FITS, 120000, addBytes); }
    catch (e) { console.warn("部分取得に失敗したので全体を取り寄せます", e); }
    if (part) return DEEP.diffImage(part.buf, P, t0, D, part.mask);
  }
  return DEEP.diffImage(await download(uri), P, t0, D);
}

self.onmessage = async (e) => {
  const { id, tic, period, t0, duration, sector, kind, tMin, tMax, full } = e.data;
  const prog = (msg, frac) => self.postMessage({ id, progress: { msg, frac } });
  bytes = 0;
  try {
    prog("MASTで観測済みのセクターを探しています…", 0.02);
    let koi = null, koiErr = null; // v2.1: 時間のかかるKOIの照会は、はじめから並行して進める
    const koiJob = kind === "var" ? null : koiCheck(tic).then((x) => { koi = x; }).catch((err) => { koiErr = "KOIの照会: " + err.message; });
    const obs = await mast({ service: "Mast.Caom.Filtered", format: "json", params: {
      columns: "obsid,sequence_number", filters: [
        { paramName: "target_name", values: [String(tic)] },
        { paramName: "obs_collection", values: ["TESS"] },
        { paramName: "dataproduct_type", values: ["timeseries"] },
        { paramName: "provenance_name", values: ["SPOC"] },
      ] } });
    if (!obs.length) throw new Error("MASTにこの星のSPOCデータが見つかりません");
    const prods = await mast({ service: "Mast.Caom.Products", format: "json",
      params: { obsid: obs.map((o) => o.obsid).join(",") } });
    const secOf = (fn) => { const m = /-s(\d{4})-/.exec(fn); return m ? parseInt(m[1], 10) : NaN; };
    const uniq = (arr) => [...new Map(arr.map((p) => [p.productFilename, p])).values()];
    // 2分間隔（-s_lc / -s_tp）だけ。20秒間隔（fast）は使わない
    const lcs = uniq(prods.filter((p) => /-s_lc\.fits$/.test(p.productFilename))).sort((a, b) => secOf(a.productFilename) - secOf(b.productFilename));
    const tps = uniq(prods.filter((p) => /-s_tp\.fits$/.test(p.productFilename)));
    const D = duration;

    // ---- 変光星の確認（v1.7）：全セクターで周期解析をやり直し、明るいとき−暗いときの差分画像を作る ----
    if (kind === "var") {
      const sectors = [], errors = [];
      let fin = 0;
      const got = await parallel(lcs, 4, async (p) => {
        const s = secOf(p.productFilename);
        try { return DEEP.varSectorCheck(await download(p.dataURI)); }
        catch (err) { errors.push(`セクター${s}: ${err.message}`); return null; }
        finally { prog(`光度曲線 ${++fin}/${lcs.length} を周期解析中…`, 0.05 + 0.6 * fin / lcs.length); }
      });
      sectors.push(...got.filter(Boolean));
      let diff = null;
      const tp = tps.find((p) => secOf(p.productFilename) === sector) || tps.sort((a, b) => secOf(a.productFilename) - secOf(b.productFilename))[0];
      if (tp && secOf(tp.productFilename) === sector) {
        prog(`ピクセルデータ（セクター${sector}、数十MB）を取得中…`, 0.72);
        try { diff = DEEP.varDiffImage(await download(tp.dataURI), period, tMin, tMax); }
        catch (err) { errors.push(`差分画像: ${err.message}`); }
      } else errors.push(`見つけたセクター${sector}のピクセルデータ（2分間隔）がありません`);
      const result = { kind: "var", at: Date.now(), sector, period, sectors, diff, errors, bytes };
      result.flags = DEEP.varFlags(result);
      self.postMessage({ id, ok: true, result });
      return;
    }

    const errors = [];
    const check = async (p) => {
      const s = secOf(p.productFilename);
      try { return DEEP.sectorCheck(await download(p.dataURI), period, D); }
      catch (err) { errors.push(`セクター${s}: ${err.message}`); if (err.net) netFail++; return null; }
    };
    let netFail = 0, diff = null, incomplete = false; // incomplete: 通信の失敗で確認の一部ができなかった（あとでやり直す）
    const makeDiff = async (tp, x) => {
      const s = secOf(tp.productFilename);
      // 別のセクターでは発見時の T0 がずれるので、そのセクターで測り直した値を使う
      const own = x && isFinite(x.period) && isFinite(x.t0);
      try {
        const d = await diffFrom(tp.dataURI, x, own ? x.period : period, own ? x.t0 : t0, D);
        if (x) d.lcDepth = x.depth * (x.crowd > 0 ? x.crowd : 1);
        if (!diff || (d.nTransits >= diff.nTransits && d.peakSnr > diff.peakSnr) || (DEEP.undecided(diff) && !DEEP.undecided(d))) diff = d;
      }
      catch (err) { if (err.net) incomplete = true; errors.push(`差分画像（セクター${s}）: ${err.message}`); }
    };

    // ---- v2.1: まず見つけたセクターだけで差分画像を作る。★候補の大半はここで別の星の減光とわかるので、残りのセクターは取り寄せない ----
    const firstLc = lcs.find((p) => secOf(p.productFilename) === sector), firstTp = tps.find((p) => secOf(p.productFilename) === sector);
    let first = null, skipped = 0;
    if (firstLc) { prog(`光度曲線（セクター${sector}）を取得・解析中…`, 0.05); first = await check(firstLc); }
    if (firstTp) { prog(`ピクセルデータ（セクター${sector}）の減光の前後を取得中…`, 0.1); await makeDiff(firstTp, first); }
    const rest = lcs.filter((p) => p !== firstLc);
    let others = [];
    if (!full && first && DEEP.isOffTarget(diff)) skipped = rest.length;
    else {
      let fin = 0;
      others = await parallel(rest, 4, async (p) => {
        const r = await check(p);
        prog(`光度曲線 ${++fin}/${rest.length} を取得・解析中…`, 0.2 + 0.5 * fin / rest.length);
        return r;
      });
    }
    const all = [first, ...others].filter(Boolean).sort((a, b) => a.sector - b.sector);
    if (!all.length) throw new Error("どのセクターの光度曲線も解析できませんでした" + (netFail ? "（ダウンロードに失敗）" : ""));
    if (netFail) incomplete = true;
    if (!firstTp) {
      // 見つけたセクターになければ、減光がいちばんはっきりしたセクターを使う（v1.9）
      const snrOf = (p) => { const x = all.find((q) => q.sector === secOf(p.productFilename)); return x && isFinite(x.snr) ? x.snr : -1; };
      const tp = tps.sort((a, b) => snrOf(b) - snrOf(a))[0];
      if (tp) { prog(`ピクセルデータ（セクター${secOf(tp.productFilename)}）を取得中…`, 0.75); await makeDiff(tp, all.find((x) => x.sector === secOf(tp.productFilename))); }
      else errors.push("ピクセルデータ（2分間隔）がありません");
    }
    // 減光が弱い・回数が少ないなどで決め手にならないときは、減光がいちばんはっきりした別のセクターでもう1回だけ作る
    if (!skipped && firstTp && (!diff || diff.peakSnr < 8 || DEEP.undecided(diff))) {
      const x = all.filter((q) => q.sector !== sector && q.snr > 5 && q.nTransits >= 2 && tps.some((p) => secOf(p.productFilename) === q.sector))
        .sort((a, b) => b.snr - a.snr)[0];
      if (x) { prog(`ピクセルデータ（セクター${x.sector}）で差分画像を作り直し中…`, 0.78); await makeDiff(tps.find((p) => secOf(p.productFilename) === x.sector), x); }
    }
    prog("全セクターを合わせて折りたたみ中…", 0.85);
    const parts = all.map((x) => ({ t: x.t, f: x.f }));
    const combined = parts.length >= 2 ? DEEP.combinedCheck(parts, period, D) : null;
    const sectors = all.map(({ t, f, time, quality, ...x }) => x);
    const corr = sectors.length >= 3 ? {
      n: sectors.length,
      rho: DEEP.spearman(sectors.map((s) => (1 - s.crowd) / s.crowd), sectors.map((s) => s.depth)),
    } : null;

    prog("KeplerのKOI判定と、近くの星を照会中…", 0.95);
    let near = null;
    const lc0 = sectors.find((x) => x.sector === sector) || sectors[0];
    const ra = diff ? diff.ra : lc0 && lc0.ra, dec = diff ? diff.dec : lc0 && lc0.dec;
    if (isFinite(ra) && isFinite(dec)) { try { near = await nearStars(tic, ra, dec); } catch (err) { errors.push("近くの星の照会: " + err.message); } }
    await koiJob; if (koiErr) errors.push(koiErr);
    const result = { at: Date.now(), tic: String(tic), period, sectors, combined, corr, diff, koi, near, errors, bytes, incomplete, skipped };
    result.flags = DEEP.deepFlags(result);
    // ここまで注意点がなければ、2分データのないセクターも、全面画像から明るさを測って確かめる（1セクター約27MB）
    if (!skipped && !incomplete && !result.flags.length && isFinite(ra) && isFinite(dec)) {
      prog("全面画像だけのセクターを確認中…", 0.97);
      const c = combined || lc0;
      try { result.ffi = await FFI.check({ ra, dec, period: c.period, duration: D, depth: c.depth, have: lcs.map((p) => secOf(p.productFilename)), parts, onBytes: addBytes }); }
      catch (err) { result.ffi = { sectors: [], errors: [err.message], skipped: 0, combined: null }; }
      result.bytes = bytes;
    }
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
