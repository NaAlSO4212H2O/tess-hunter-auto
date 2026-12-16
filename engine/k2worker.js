// ケプラー衛星の後半の観測（K2）の1つの星を調べる。30分間隔の光度曲線を、TESSと同じ探索にかける
//   EVEREST（衛星のぶれを補正した光度曲線、MAST）で探し、信号があれば公式の光度曲線（PDCSAP）でも同じ減光があるか確かめる
importScripts("net.js", "fits.js", "bls.js", "judge.js");
(() => {
  const SIZE = { L: 1, X: 1, B: 1, A: 1, I: 2, J: 4, E: 4, K: 8, D: 8, C: 8, M: 16, P: 8, Q: 16 };
  // 最初の表から、指定した列だけを読む。ファイルの先頭だけでも読める（EVERESTは13MBあるが、使うのは先頭の約415KB）
  function table(buf, want) {
    const by = new Uint8Array(buf), dv = new DataView(buf), p = FITS.parseHeader(by, 0), h = FITS.parseHeader(by, p.dataStart), c = h.cards, out = {};
    if (c.XTENSION !== "BINTABLE") throw new Error("光度曲線の形が想定と違う");
    const end = h.dataStart + c.NAXIS1 * c.NAXIS2; if (end > by.length) throw Object.assign(new Error("データが足りない"), { need: end }); // 長い観測では表が大きい
    for (let i = 1, off = 0; i <= c.TFIELDS; i++) {
      const m = /^\s*(\d*)([A-Z])/.exec(c["TFORM" + i]), name = String(c["TTYPE" + i] || "").trim(), t = m[2];
      if (want.includes(name)) {
        const a = out[name] = new Float64Array(c.NAXIS2);
        for (let r = 0, q = h.dataStart + off; r < c.NAXIS2; r++, q += c.NAXIS1) a[r] = t === "D" ? dv.getFloat64(q) : t === "E" ? dv.getFloat32(q) : t === "K" ? Number(dv.getBigInt64(q)) : dv.getInt32(q);
      }
      off += (m[1] === "" ? 1 : +m[1]) * SIZE[t];
    }
    for (const n of want) if (!out[n]) throw new Error("列がない: " + n);
    return { primary: p.cards, ...out };
  }
  async function get(url, range) {
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(90000), headers: range ? { Range: `bytes=0-${range - 1}` } : {} });
        if (res.status === 404 || res.status === 403) { if (res.body) res.body.cancel(); throw Object.assign(new Error("HTTP 404"), { stop: true }); }
        if (range ? res.status !== 206 : !res.ok) { if (res.body) res.body.cancel(); throw new Error("HTTP " + res.status); }
        return await res.arrayBuffer();
      } catch (e) { if (e.stop || i >= 2) throw e; await new Promise((r) => setTimeout(r, 4000 * (i + 1))); }
    }
  }
  // 探索は10分のマス目で動くので、30分の1点を、同じ値の3点に分けて渡す
  function spread(T, Y, bad) {
    const t = [], f = [], d = 29.42 / 3 / 1440;
    for (let i = 0; i < T.length; i++) if (Number.isFinite(T[i]) && Number.isFinite(Y[i]) && !bad(i)) for (const o of [-1, 0, 1]) { t.push(T[i] + o * d); f.push(Y[i]); }
    return [Float64Array.from(t), Float64Array.from(f), null];
  }
  // EVERESTの印のうち、使わない点（ケプラーの品質の印1〜17のうち主なものと、EVERESTが外れ値などとした23〜25）
  const BITS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 16, 17, 23, 24, 25];
  const evBad = (q) => BITS.some((z) => Math.floor(q / 2 ** (z - 1)) % 2);
  const strong = (s) => JUDGE.isStrong(s.best, s.vet) && !JUDGE.isWave(s.vet);
  // 別の光度曲線で、同じ時刻の減光の深さを測る
  function measure(a, b) { const f = BLS.detrend(a.binned.t, a.binned.f, Math.max(1, 3 * b.duration)), v = BLS.vet(a.binned.t, f.flux, b); return { depth: v.depth, snr: v.snr / Math.sqrt(3), n: v.nTransits }; }
  const slim = (a, src) => a.signals.map((s) => ({ src, best: { period: s.best.period, t0: s.best.t0, duration: s.best.duration, depth: s.best.depth, sde: s.best.sde }, vet: s.vet }));
  self.onmessage = async (e) => {
    const { id, ev, pdc } = e.data;
    try {
      let bytes = 0;
      const want = ["TIME", "FLUX", "QUALITY"]; let eb = await get(ev, 460800), E; bytes += eb.byteLength;
      try { E = table(eb, want); } catch (x) { if (!(x.need < 3e6)) throw x; eb = await get(ev, x.need); bytes += eb.byteLength; E = table(eb, want); }
      const ok = E.FLUX.filter(Number.isFinite), mid = BLS.median(Array.from(ok)); // 外れ値の印（25）が付いた点のうち、暗いほうは残す。深い減光が外れ値として消されていることがある
      const A = BLS.analyze(...spread(E.TIME, E.FLUX, (i) => evBad(E.QUALITY[i]) && !(E.FLUX[i] < mid && !evBad(E.QUALITY[i] % 2 ** 24))));
      let sig = slim(A, "EVEREST"), B = null, P = null;
      if (A.signals.some((s) => (s.vet.mes || 0) >= 6)) {
        const pb = await get(pdc); bytes += pb.byteLength;
        P = table(pb, ["TIME", "PDCSAP_FLUX", "SAP_QUALITY"]); B = BLS.analyze(...spread(P.TIME, P.PDCSAP_FLUX, (i) => P.SAP_QUALITY[i] !== 0));
        for (const s of sig) s.other = measure(B, s.best);
        // 深い減光は、EVERESTでは浅くなることがある。公式の光度曲線ではっきりしていて、EVERESTでも同じ時刻に減光があるものは、そちらの値を使う
        if (!sig.some(strong)) {
          const more = slim(B, "PDCSAP").filter(strong).map((s) => ({ ...s, other: measure(A, s.best) })).filter((s) => s.other.snr >= 5 && s.other.depth > 0.2 * s.vet.depth);
          if (more.length) sig = more;
        }
      }
      const h = P ? P.primary : {}, { pg, ...variab } = A.variab;
      self.postMessage({ id, ok: true, bytes, strong: sig.some(strong), summary: { kepmag: h.KEPMAG, ra: h.RA_OBJ, dec: h.DEC_OBJ, variab, signals: sig.map((s, idx) => ({ idx, ...s })) } });
    } catch (err) { self.postMessage({ id, ok: false, error: String(err && err.message || err) }); }
  };
})();
