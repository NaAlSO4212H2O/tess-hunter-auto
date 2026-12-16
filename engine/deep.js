// 候補の詳しい確認（v1.4。変光星の確認は v1.7）
//  1. 全セクターの光度曲線で、同じ周期の減光が同じ深さで出るか（セクターごとに周期±1%だけを探す）
//  2. 全セクターを合わせた折りたたみで、奇数回/偶数回・位相0.5（二次食）を確かめる
//  3. セクターごとの深さが、近くの星の光の混ざり具合（CROWDSAP）と連動していないか
//  4. ピクセルデータの差分画像（トランジットの直前直後 − トランジット中）で、暗くなった場所がターゲットか
// FITS と BLS（fits.js, bls.js）を先に読み込んでおくこと。
(function (root) {
  const B = () => root.BLS || globalThis.BLS, F = () => root.FITS || globalThis.FITS;

  // 1セクター分の光度曲線を、発見時の周期の近くだけで調べる
  function sectorCheck(buf, P, Dd) {
    const lc = F().readTessLightCurve(buf);
    const L = lc.lc, h = lc.lcHeader, p = lc.primary;
    let { t, f } = B().clean(L.TIME, L.PDCSAP_FLUX, L.QUALITY);
    if (t.length < 200) throw new Error("有効なデータ点が少なすぎます");
    ({ t, f } = B().binTime(t, f, 10 / 1440));
    const win = Math.min(3, Math.max(1, 3 * Dd));
    const dt = B().detrend(t, f, win);
    const c = B().clipUpper(t, dt.flux, 4);
    const res = B().bls(c.t, c.f, { pMin: P * 0.99, pMax: P * 1.01, durations: [Dd], nBins: 400, noCap: true });
    const v = B().vet(c.t, c.f, res.best);
    return {
      sector: p.SECTOR, crowd: h.CROWDSAP, period: res.best.period, t0: res.best.t0, ra: p.RA_OBJ, dec: p.DEC_OBJ,
      depth: v.depth, snr: v.snr, nTransits: v.nTransits, oddEvenSig: v.oddEvenSig, secSig: v.secSig, parity: B().parityTiming(c.t, c.f, res.best),
      t: c.t, f: c.f, time: L.TIME, quality: L.QUALITY,
    };
  }

  // 全セクターを合わせて、周期を絞り込み、奇偶差・二次食を測る
  function combinedCheck(parts, P, Dd) {
    const n = parts.reduce((a, x) => a + x.t.length, 0);
    const idx = [];
    parts.forEach((x, i) => { for (let k = 0; k < x.t.length; k++) idx.push([x.t[k], x.f[k]]); });
    idx.sort((a, b) => a[0] - b[0]);
    const t = Float64Array.from(idx, (x) => x[0]), f = Float64Array.from(idx, (x) => x[1]);
    // v1.9: 1セクターで決めた周期の誤差は「継続時間 ÷ 観測期間」くらいある。長い減光では±0.2%を超えるので、探す幅を合わせて広げる
    const rel = Math.min(0.01, Math.max(0.002, Dd / 25));
    const res = B().bls(t, f, { pMin: P * (1 - rel), pMax: P * (1 + rel), durations: [Dd], nBins: 400 });
    let best = res.best, v = B().vet(t, f, best);
    const rb = B().refineEphemeris(t, f, best), v2 = B().vet(t, f, rb); // v2.0: 周期を細かく決め直す
    if (v2.snr >= 0.97 * v.snr) { best = rb; v = v2; }
    return { n, span: t[t.length - 1] - t[0], period: best.period, t0: best.t0, snrRed: v.snrRed, secSigR: v.secSigR, sec2: v.sec2, duration: Dd, trap: B().trapFit(t, f, best), depth: v.depth, snr: v.snr,
      nTransits: v.nTransits, oddEvenSig: v.oddEvenSig, dOdd: v.dOdd, dEven: v.dEven, secSig: v.secSig, dSec: v.dSec, parity: B().parityTiming(t, f, best) };
  }

  // 順位相関（スピアマン）
  function spearman(x, y) {
    const rank = (a) => {
      const o = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]);
      const r = new Array(a.length);
      for (let i = 0; i < o.length;) {
        let j = i; while (j + 1 < o.length && o[j + 1][0] === o[i][0]) j++;
        for (let k = i; k <= j; k++) r[o[k][1]] = (i + j) / 2;
        i = j + 1;
      }
      return r;
    };
    const rx = rank(x), ry = rank(y), n = x.length;
    const mx = rx.reduce((a, b) => a + b, 0) / n, my = ry.reduce((a, b) => a + b, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) { sxy += (rx[i] - mx) * (ry[i] - my); sxx += (rx[i] - mx) ** 2; syy += (ry[i] - my) ** 2; }
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
  }

  // 差分画像の共通部分：各時刻を「グループ（周期番号）」と「a / b」に振り分け、
  // グループごとに「a の平均 − b の平均」を作って全グループで平均し、どの画素が変化したかを調べる
  //   惑星: a = トランジットの直前直後、b = トランジット中（暗くなった画素が正）
  //   変光星: a = 明るいとき、b = 暗いとき（変光している画素が正）。v1.7
  function groupDiff(tp, classify, minN) {
    const { time, quality, flux, nx, ny } = tp;
    const npx = nx * ny;
    const groups = new Map();
    for (let r = 0; r < time.length; r++) {
      if (!isFinite(time[r]) || quality[r] !== 0) continue;
      let ok = true;
      for (let k = 0; k < npx; k++) if (!isFinite(flux[r * npx + k])) { ok = false; break; }
      if (!ok) continue;
      const c = classify(time[r]);
      if (!c) continue;
      if (!groups.has(c.g)) groups.set(c.g, { a: new Float64Array(npx), a2: new Float64Array(npx), na: 0, b: new Float64Array(npx), b2: new Float64Array(npx), nb: 0 });
      const g = groups.get(c.g), acc = g[c.k], acc2 = g[c.k + "2"];
      for (let k = 0; k < npx; k++) { const v = flux[r * npx + k]; acc[k] += v; acc2[k] += v * v; }
      c.k === "a" ? g.na++ : g.nb++;
    }
    const diffs = [], refs = [], whites = []; // whites: 1枚ごとのばらつきから見積もった、差の分散（v1.9）
    for (const g of groups.values()) {
      if (g.na < minN || g.nb < minN) continue;
      const d = new Float64Array(npx), o = new Float64Array(npx), w = new Float64Array(npx);
      for (let k = 0; k < npx; k++) {
        const ma = g.a[k] / g.na, mb = g.b[k] / g.nb;
        o[k] = ma; d[k] = ma - mb;
        w[k] = Math.max(g.a2[k] / g.na - ma * ma, 0) / (g.na - 1) + Math.max(g.b2[k] / g.nb - mb * mb, 0) / (g.nb - 1);
      }
      diffs.push(d); refs.push(o); whites.push(w);
    }
    return { diffs, refs, whites };
  }

  // spatial = true（変光星用）：S/N を「周期ごとのばらつき」ではなく「画像の中のばらつき（ほとんど変化しない画素）」と比べて測る。
  // 食連星を半分の周期で折りたたむと、深い主食と浅い副食が交互に入って周期ごとの差がばらつき、本物の変光でも S/N が低く出るため
  // v1.9: トランジットが2〜4回しかないと、回ごとのばらつきが「たまたま」小さい画素が必ず出て、S/N が異常に高くなる。
  // その画素を減光源と取り違え、ターゲット自身の減光を「別の星（混入）」と誤判定していた（周期が長い候補ほど多い）。
  // 1枚ごとのばらつき（何十枚もあるので確か）を下限にし、回ごとのばらつきは全画素の傾向と混ぜて見積もる
  function evaluateDiff(tp, diffs, refs, whites, spatial = false) {
    const { nx, ny, apHeader: ah, primary } = tp;
    const npx = nx * ny, m = diffs.length;
    const diff = new Float64Array(npx), ref = new Float64Array(npx), snr = new Float64Array(npx);
    const varB = new Float64Array(npx), varW = new Float64Array(npx), ratios = [];
    for (let k = 0; k < npx; k++) {
      let s = 0, s2 = 0, sr = 0, w = 0;
      for (let j = 0; j < m; j++) { s += diffs[j][k]; s2 += diffs[j][k] ** 2; sr += refs[j][k]; w += whites[j][k]; }
      const mean = s / m;
      diff[k] = mean; ref[k] = sr / m;
      varB[k] = Math.max(s2 / m - mean * mean, 0) * m / (m - 1); varW[k] = w / m;
      if (varW[k] > 0) ratios.push(varB[k] / varW[k]);
    }
    ratios.sort((a, b) => a - b);
    const scale = Math.max(1, ratios.length ? ratios[ratios.length >> 1] : 1), nu0 = 4;
    for (let k = 0; k < npx; k++) {
      const v = Math.max(varW[k], ((m - 1) * varB[k] + nu0 * scale * varW[k]) / (m - 1 + nu0));
      snr[k] = v > 0 ? diff[k] / Math.sqrt(v / m) : 0;
    }
    if (spatial) {
      const sorted = Array.from(diff).sort((a, b) => a - b), med = sorted[sorted.length >> 1];
      const dev = Array.from(diff, (v) => Math.abs(v - med)).sort((a, b) => a - b);
      const sig = Math.max(1.4826 * dev[dev.length >> 1], 1e-9);
      for (let k = 0; k < npx; k++) snr[k] = (diff[k] - med) / sig;
    }
    // ターゲットの画素位置（APERTURE の WCS の参照点がターゲット。FITS は1始まりなので1を引く）
    const tx = (ah && ah.CRPIX1 != null ? ah.CRPIX1 : (nx + 1) / 2) - 1;
    const ty = (ah && ah.CRPIX2 != null ? ah.CRPIX2 : (ny + 1) / 2) - 1;
    // S/N 最大の画素のまわり3×3（S/N>3 の画素だけ）で重み付き重心
    let kp = 0;
    for (let k = 1; k < npx; k++) if (snr[k] > snr[kp]) kp = k;
    const px = kp % nx, py = (kp / nx) | 0;
    let sw = 0, sx = 0, sy = 0;
    for (let y = py - 1; y <= py + 1; y++) for (let x = px - 1; x <= px + 1; x++) {
      if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const k = y * nx + x;
      if (snr[k] > 3 && diff[k] > 0) { sw += diff[k]; sx += diff[k] * x; sy += diff[k] * y; }
    }
    const cx = sw > 0 ? sx / sw : px, cy = sw > 0 ? sy / sw : py;
    // 画素のずれ → 空の上のずれ（秒角）。CDELT と PC 行列の線形近似（1画素≒21秒角）
    const cd1 = ah && ah.CDELT1 || -21 / 3600, cd2 = ah && ah.CDELT2 || 21 / 3600;
    const pc = [[ah && ah.PC1_1 != null ? ah.PC1_1 : 1, ah && ah.PC1_2 || 0], [ah && ah.PC2_1 || 0, ah && ah.PC2_2 != null ? ah.PC2_2 : 1]];
    const dx = cx - tx, dy = cy - ty;
    const dRAcos = cd1 * (pc[0][0] * dx + pc[0][1] * dy), dDec = cd2 * (pc[1][0] * dx + pc[1][1] * dy);
    const offsetArcsec = Math.hypot(dRAcos, dDec) * 3600;
    const ra0 = ah && ah.CRVAL1 != null ? ah.CRVAL1 : primary.RA_OBJ, de0 = ah && ah.CRVAL2 != null ? ah.CRVAL2 : primary.DEC_OBJ;
    const srcRa = ra0 + dRAcos / Math.cos(de0 * Math.PI / 180), srcDec = de0 + dDec;
    const pa = (Math.atan2(dRAcos, dDec) * 180 / Math.PI + 360) % 360; // 北から東回り
    const kt = Math.round(ty) * nx + Math.round(tx);
    const inside = Math.round(tx) >= 0 && Math.round(tx) < nx && Math.round(ty) >= 0 && Math.round(ty) < ny;
    return {
      sector: primary.SECTOR, nTransits: m, nx, ny, diff: Array.from(diff), snr: Array.from(snr), ref: Array.from(ref),
      tx, ty, cx, cy, peakSnr: snr[kp], targetSnr: inside ? snr[kt] : NaN,
      peakFrac: ref[kp] > 0 ? diff[kp] / ref[kp] : NaN, targetFrac: inside && ref[kt] > 0 ? diff[kt] / ref[kt] : NaN,
      offsetArcsec, posAngle: pa, srcRa, srcDec, ra: ra0, dec: de0,
    };
  }

  // 惑星：1回のトランジットごとに「直前直後の平均 − トランジット中の平均」
  // v2.1: 差分画像に使う時刻の行だけを選ぶ。信号が強ければ、S/N が35になる回数だけ（最低8回）に絞る
  function diffRows(time, quality, P, t0, Dd, snr) {
    const outW = Math.max(Dd, 1 / 24), half = 0.8 * Dd + outW, n = time.length, by = new Map();
    for (let i = 0; i < n; i++) {
      if (!isFinite(time[i]) || quality[i] !== 0) continue;
      const ep = Math.round((time[i] - t0) / P), x = Math.abs(time[i] - (t0 + ep * P));
      if (x >= half) continue;
      const g = by.get(ep) || { ep, a: i, b: i, nIn: 0, nOut: 0 }; g.b = i; by.set(ep, g);
      if (x < 0.4 * Dd) g.nIn++; else if (x > 0.8 * Dd) g.nOut++;
    }
    const full = (g, k) => g[k] * 2 / 1440;
    let use = [...by.values()].filter((g) => g.nIn >= 3 && g.nOut >= 3);
    const need = Math.max(8, Math.ceil(use.length * (35 / Math.max(snr, 1)) ** 2));
    if (use.length > need) use = use.sort((x, y) => full(y, "nIn") + full(y, "nOut") - full(x, "nIn") - full(x, "nOut")).slice(0, need);
    use.sort((x, y) => x.a - y.a);
    const rows = [];
    for (const g of use) { const l = rows[rows.length - 1]; if (l && g.a <= l[1] + 50) l[1] = Math.max(l[1], g.b + 1); else rows.push([g.a, g.b + 1]); }
    return rows;
  }
  function diffImage(buf, P, t0, Dd, mask) {
    const tp = F().readTessTpf(buf, mask);
    const outW = Math.max(Dd, 1 / 24);
    const { diffs, refs, whites } = groupDiff(tp, (t) => {
      const ep = Math.round((t - t0) / P), dtc = Math.abs(t - (t0 + ep * P));
      if (dtc < 0.4 * Dd) return { g: ep, k: "b" };
      if (dtc > 0.8 * Dd && dtc < 0.8 * Dd + outW) return { g: ep, k: "a" };
      return null;
    }, 3);
    if (diffs.length < 2) throw new Error("差分画像に使えるトランジットが2回未満です");
    return evaluateDiff(tp, diffs, refs, whites);
  }

  // 変光星（v1.7）：1周期ごとに「明るいとき（極大の前後）の平均 − 暗いとき（極小の前後）の平均」
  // 周期が長い星は1セクターに数周期しかないので、1周期の中で比べて、ゆっくりした装置の変化の影響を減らす
  function varDiffImage(buf, P, tMin, tMax) {
    const tp = F().readTessTpf(buf);
    const w = 0.08; // 極小・極大の前後、周期の±8%
    const phMax = ((((tMax - tMin) / P) % 1) + 1) % 1;
    const { diffs, refs, whites } = groupDiff(tp, (t) => {
      const x = (t - tMin) / P, cyc = Math.floor(x + 0.25), ph = x - Math.floor(x);
      const dMin = Math.min(ph, 1 - ph), dMax = Math.abs(((ph - phMax + 1.5) % 1) - 0.5);
      if (dMin < w) return { g: cyc, k: "b" };
      if (dMax < w) return { g: cyc, k: "a" };
      return null;
    }, 2);
    if (diffs.length < 2) throw new Error("差分画像に使える周期が2回未満です");
    return evaluateDiff(tp, diffs, refs, whites, true);
  }

  // 変光星（v1.7）：1セクター分の光度曲線で周期解析をやり直す（ゆっくりした変動は除かない）
  function varSectorCheck(buf) {
    const lc = F().readTessLightCurve(buf);
    const L = lc.lc, h = lc.lcHeader, p = lc.primary;
    let { t, f } = B().clean(L.TIME, L.PDCSAP_FLUX, L.QUALITY);
    if (t.length < 200) throw new Error("有効なデータ点が少なすぎます");
    ({ t, f } = B().binTime(t, f, 10 / 1440));
    const v = B().variability(t, f);
    return { sector: p.SECTOR, crowd: h.CROWDSAP, period: v.period, ptp: v.ptp, snr: v.snr, isVar: v.isVar };
  }
  // 同じ周期か（2倍・半分も同じとみなす。接触連星などは周期解析で半分の周期が出やすい）
  const samePeriod = (a, b, tol = 0.02) => [1, 2, 0.5].some((k) => Math.abs(a / (b * k) - 1) < tol);

  // 差分画像だけで「近くの別の星の減光」とはっきり言えるか（deepFlags の条件より厳しめ。v2.1）
  // 減光が2〜3回しか写っていないと、たまたま別の画素が目立つことがある。ターゲットの画素の減光が、誤差を考えると
  // 光度曲線の深さと矛盾しないなら、「別の星」とは決められない（既知の惑星101例のうち2例を、これで誤って混入にしていた）
  const undecided = (di) => !!(di && di.lcDepth > 0 && di.nTransits < 4 && di.targetSnr > 0 && di.targetFrac * (1 + 3 / di.targetSnr) >= di.lcDepth);
  const isOffTarget = (di) => !!(di && !undecided(di) && di.nTransits >= 3 && di.peakSnr >= 8 && di.offsetArcsec > 15 && !(isFinite(di.targetFrac) && di.peakFrac > 0 && di.targetFrac / di.peakFrac >= 0.4));
  // 1回おきに減光の時刻がずれる（周期2倍の食連星）。全セクターの合計で測り、1セクターしかなければその値を使う
  function parityShift(d) {
    const p = d && (d.combined ? d.combined.parity : d.sectors && d.sectors.length === 1 ? d.sectors[0].parity : null);
    return p && p.sig > 5 && Math.abs(p.diffMin) > 3 ? p : null;
  }
  // 結果から注意点を作る（app.js の判定に使う）
  function deepFlags(d) {
    const fl = [];
    if (!d) return fl;
    if (d.kind === "var") return varFlags(d);
    const di = d.diff;
    // 明るいターゲットでは重心の位置だけでは偏るので、画素ごとの減光率も比べる（v1.4.1）
    // ターゲット画素の減光率が、いちばん暗くなった画素の半分以上あれば、ターゲット自身の減光とみなす
    const fracRatio = di && isFinite(di.targetFrac) && di.peakFrac > 0 ? di.targetFrac / di.peakFrac : 0;
    if (di) di.fracRatio = fracRatio;
    const off = di && di.peakSnr >= 5 && di.offsetArcsec > 10 && fracRatio < 0.5;
    if (off && undecided(di)) fl.push(`差分画像では減光源を決められない（写っている減光が${di.nTransits}回だけで、誤差が大きい）`);
    else if (off)
      fl.push(`差分画像で減光源がターゲットから約${Math.round(di.offsetArcsec)}秒角ずれる（S/N ${di.peakSnr.toFixed(0)}、ターゲット画素は ${isFinite(di.targetSnr) ? di.targetSnr.toFixed(1) : "?"}）：近くの別の星が原因の可能性が高い`);
    // v1.8: 順位相関だけでなく、「深さが混入量 (1−CROWDSAP)/CROWDSAP に比例する」（別の星の信号のときの変わり方）ほうが
    // 「深さは一定」（ターゲット自身の信号）よりはっきり合うときだけ注意を出す。混入量がほとんど変わらないセクターどうしの、
    // わずかな深さの揺れで注意が出るのを防ぐ
    const bt = blendTest(d);
    if (d.corr && d.corr.n >= 6 && d.corr.rho > 0.6 && bt && bt.dchi2 > 9)
      fl.push(`セクターごとの深さが混入量と連動（順位相関 ρ=${d.corr.rho.toFixed(2)}、${d.corr.n}セクター、比例のほうが一定より合う Δχ²=${bt.dchi2.toFixed(0)}）：別の星の信号の可能性`);
    const c = d.combined;
    // v2.0: ゆっくりした雑音も考えた有意さで判断する（古い結果には値がないので、これまでの値を使う）
    const ss = c ? (isFinite(c.secSigR) && c.secSigR != null ? c.secSigR : c.secSig) : 0;
    if (ss > 3) fl.push(`全セクター合計で位相0.5にも減光（${ss.toFixed(1)}σ）：食連星の可能性`);
    // v2.0: 位相0.5以外の副食も、全セクターを合わせて探す（だ円軌道。1セクターでは浅くて見えないことが多い）
    const s2 = c && c.sec2;
    if (s2 && s2.sig > 6 && s2.depth > 0.02 * c.depth && !(c.dSec < -0.02 * c.depth) && Math.abs(Math.abs(s2.phase) - 0.5) > c.duration / c.period / 2)
      fl.push(`全セクター合計で位相${s2.phase.toFixed(3)}にも減光（${Math.round(s2.depth * 1e6)} ppm、${s2.sig.toFixed(1)}σ）：だ円軌道の食連星の可能性`);
    if (c && c.oddEvenSig > 3) fl.push(`全セクター合計で奇数回と偶数回の深さが違う（${c.oddEvenSig.toFixed(1)}σ）：周期2倍の食連星の可能性`);
    const ps = parityShift(d);
    if (ps) fl.push(`奇数回と偶数回で減光の時刻が${Math.abs(ps.diffMin).toFixed(0)}分ずれる（${ps.sig.toFixed(1)}σ）：周期2倍の食連星`);
    // v1.8: Kepler の KOI 判定と照合（同じ周期・2倍・半分）
    const km = koiMatch(d);
    if (km) {
      const r = km.row, name = String(r.kepoi_name || "").replace(/^K0*/, "KOI-");
      if (/FALSE POSITIVE/i.test(r.koi_disposition) && (r.koi_fpflag_co == 1 || r.koi_fpflag_ec == 1))
        fl.push(`Keplerが同じ周期の信号（${name}、${(+r.koi_period).toFixed(4)}日）を誤検出と判定（${r.koi_fpflag_co == 1 ? "重心のずれ" : ""}${r.koi_fpflag_co == 1 && r.koi_fpflag_ec == 1 ? "・" : ""}${r.koi_fpflag_ec == 1 ? "別の天体と周期が一致" : ""}）：近くの別の星が原因`);
      else if (/FALSE POSITIVE/i.test(r.koi_disposition))
        fl.push(`Keplerが同じ周期の信号（${name}）を誤検出と判定（${r.koi_fpflag_ss == 1 ? "二次食あり：食連星" : "その他の理由"}）`);
      else fl.push(`Keplerですでに知られた信号（${name}、判定: ${r.koi_disposition}）`);
    }
    // v1.8: 1画素（21秒角）以内に、減光を説明できる星（差分画像では区別できない近さ）
    const sus = nearSuspects(d);
    if (sus.length) {
      const b = sus[0];
      fl.push(`1画素（21秒角）以内に、減光を説明できる星が${sus.length}個（例: TIC ${b.id}、${b.sep.toFixed(0)}″、Tmag ${b.tmag.toFixed(1)}、必要な食の深さ ${(b.need * 100).toFixed(1)}%）：差分画像では見分けられない近さ`);
    }
    // 惑星なら、深さはどのセクターでもほぼ同じ。いちばんはっきりしたセクターの半分より明らかに浅い（3σ）セクターが多ければ、雑音か一時的な変化
    if (d.sectors && d.sectors.length >= 2) {
      const ss = d.sectors.filter((s) => s.snr > 0 && s.depth > 0), top = ss.slice().sort((a, b) => b.snr - a.snr)[0], n = d.sectors.length - 1;
      if (top) {
        const sig = (s) => (0.5 * top.depth - s.depth) / Math.hypot(0.5 * top.depth / top.snr, s.depth / s.snr);
        const low = d.sectors.filter((s) => s !== top && (s.depth > 0 && s.snr > 0 ? sig(s) > (n === 1 ? 3.5 : 3) : top.snr > 10)).length;
        if (low >= Math.min(2, n) && low >= n / 2) fl.push(`セクターごとに深さが大きく違う（${low}/${n}セクターで、セクター${top.sector}の半分より明らかに浅い）：雑音か一時的な変化の可能性`);
      }
    }
    if (d.sectors && d.sectors.length >= 3) {
      const weak = d.sectors.filter((s) => s.snr < 3).length;
      if (weak / d.sectors.length > 0.5) fl.push(`他のセクターの半数以上で同じ減光が見えない（${weak}/${d.sectors.length}）`);
    }
    return fl;
  }

  // 深さ一定のモデルと、深さ ∝ 混入量 のモデルの当てはまりを比べる（v1.8）
  function blendTest(d) {
    const ss = (d.sectors || []).filter((x) => x.crowd > 0 && x.crowd <= 1 && x.depth > 0 && x.snr > 0);
    if (ss.length < 4) return null;
    const y = ss.map((x) => x.depth), e = ss.map((x) => x.depth / x.snr), xv = ss.map((x) => (1 - x.crowd) / x.crowd);
    const w = e.map((v) => 1 / (v * v));
    const sw = w.reduce((a, b) => a + b, 0);
    const c = y.reduce((a, v, i) => a + w[i] * v, 0) / sw;                       // 一定
    const A = y.reduce((a, v, i) => a + w[i] * v * xv[i], 0) / xv.reduce((a, v, i) => a + w[i] * v * v, 0); // 比例
    const chiC = y.reduce((a, v, i) => a + w[i] * (v - c) ** 2, 0);
    const chiB = y.reduce((a, v, i) => a + w[i] * (v - A * xv[i]) ** 2, 0);
    return { chiConst: chiC, chiBlend: chiB, dchi2: chiC - chiB };
  }

  // KOI 表から、同じ周期（2倍・半分を含む、1%以内）の行を探す（v1.8）
  function koiMatch(d) {
    if (!d.koi || !d.koi.rows || !d.koi.rows.length) return null;
    const P = d.combined ? d.combined.period : d.period;
    if (!(P > 0)) return null;
    const row = d.koi.rows.find((r) => [1, 2, 0.5].some((k) => Math.abs(P / (r.koi_period * k) - 1) < 0.01));
    return row ? { row } : null;
  }
  // 近くの星のうち、1画素以内で「その星が50%以下の食をすれば、今回の深さを説明できる」もの（v1.8）
  function nearSuspects(d) {
    if (!d.near || !d.near.length) return [];
    const tgt = d.near.find((r) => r.id === String(d.tic)) || d.near.slice().sort((a, b) => a.sep - b.sep)[0];
    const depth = d.combined ? d.combined.depth : (d.sectors && d.sectors[0] ? d.sectors[0].depth : NaN);
    if (!tgt || !(depth > 0)) return [];
    return d.near.filter((r) => r !== tgt && r.id !== tgt.id && r.sep <= 21)
      .map((r) => ({ ...r, need: depth * (1 + Math.pow(10, 0.4 * (r.tmag - tgt.tmag))) }))
      .filter((r) => r.need <= 0.5).sort((a, b) => a.need - b.need);
  }

  // 変光星の確認結果から注意点を作る（v1.7）
  function varFlags(d) {
    const fl = [];
    const di = d.diff;
    const fracRatio = di && isFinite(di.targetFrac) && di.peakFrac > 0 ? di.targetFrac / di.peakFrac : 0;
    if (di) di.fracRatio = fracRatio;
    if (di && di.peakSnr >= 5 && di.offsetArcsec > 10 && fracRatio < 0.5)
      fl.push(`変光している画素がターゲットから約${Math.round(di.offsetArcsec)}秒角ずれる（S/N ${di.peakSnr.toFixed(0)}、ターゲット画素は ${isFinite(di.targetSnr) ? di.targetSnr.toFixed(1) : "?"}）：近くの別の星の変光の可能性が高い`);
    if (di && di.peakSnr < 5) fl.push(`差分画像で変光がはっきりしない（最大S/N ${di.peakSnr.toFixed(1)}）`);
    const others = (d.sectors || []).filter((s) => s.sector !== d.sector);
    if (others.length >= 2) {
      const ok = others.filter((s) => s.isVar && samePeriod(s.period, d.period)).length;
      d.match = { ok, n: others.length };
      if (ok / others.length < 0.5) fl.push(`他のセクターでは同じ周期の変光が見えない（${others.length}セクター中${ok}）：装置の影響か、一時的な変化の可能性`);
    }
    return fl;
  }
  const isVarBlend = (d) => varFlags(d).some((f) => /^変光している画素がターゲットから/.test(f));
  const isVarUnconfirmed = (d) => varFlags(d).some((f) => /^他のセクターでは同じ周期|はっきりしない/.test(f));

  const api = { sectorCheck, combinedCheck, spearman, diffImage, diffRows, isOffTarget, undecided, parityShift, deepFlags, varDiffImage, varSectorCheck, varFlags, samePeriod, isVarBlend, isVarUnconfirmed, koiMatch, nearSuspects, blendTest };
  if (typeof module !== "undefined") module.exports = api;
  else root.DEEP = api;
})(typeof self !== "undefined" ? self : this);
