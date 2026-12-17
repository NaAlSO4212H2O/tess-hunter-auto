// 光度曲線の前処理・BLS（Box Least Squares）・簡易検証
(function (root) {
  function median(a) {
    const s = Float64Array.from(a).sort();
    const n = s.length;
    if (n === 0) return NaN;
    return n % 2 ? s[(n - 1) >> 1] : 0.5 * (s[n / 2 - 1] + s[n / 2]);
  }
  function mad(a) {
    const m = median(a);
    return 1.4826 * median(a.map((x) => Math.abs(x - m)));
  }

  // 1. 品質フラグ・NaN を除去し、規格化
  function clean(time, flux, quality) {
    const t = [], f = [];
    for (let i = 0; i < time.length; i++) {
      if (!isFinite(time[i]) || !isFinite(flux[i])) continue;
      if (quality && quality[i] !== 0) continue;
      t.push(time[i]); f.push(flux[i]);
    }
    const m = median(f);
    return { t: Float64Array.from(t), f: Float64Array.from(f, (x) => x / m) };
  }

  // 2. 時間でビン化（既定 10 分）
  function binTime(t, f, binDays) {
    const ot = [], of = [], t00 = t[0]; // v2.1: 等間隔のマス目にそろえる（探索と周期解析で使う）
    let i = 0;
    while (i < t.length) {
      const end = t00 + (Math.floor((t[i] - t00) / binDays + 1e-9) + 1) * binDays;
      let st = 0, sf = 0, n = 0;
      do { st += t[i]; sf += f[i]; n++; i++; } while (i < t.length && t[i] < end - 1e-9);
      ot.push(st / n); of.push(sf / n);
    }
    return { t: Float64Array.from(ot), f: Float64Array.from(of) };
  }

  // 3. 移動中央値でゆっくりした変動を除去（窓幅 windowDays）
  function detrend(t, f, windowDays) {
    const n = t.length;
    const trend = runningMedian(t, f, windowDays / 2);
    const d = new Float64Array(n);
    for (let i = 0; i < n; i++) d[i] = f[i] / trend[i];
    return { flux: d, trend };
  }

  // 4. 上向きの外れ値だけ除く（減光は残す）
  function clipUpper(t, f, nsig) {
    const m = median(f), s = mad(f);
    const ot = [], of = [];
    for (let i = 0; i < t.length; i++) if (f[i] < m + nsig * s) { ot.push(t[i]); of.push(f[i]); }
    return { t: Float64Array.from(ot), f: Float64Array.from(of) };
  }

  // 5. BLS 周期探索
  // opts: pMin, pMax (日), durations (日の配列), nBins
  function bls(t, f, opts) {
    const N = t.length;
    const T = t[N - 1] - t[0];
    const pMin = opts.pMin, pMax = opts.noCap ? opts.pMax : Math.min(opts.pMax, T / 2);
    const durs = opts.durations;
    const nb = opts.nBins || 300;
    let mean = 0;
    for (let i = 0; i < N; i++) mean += f[i];
    mean /= N;
    const y = new Float64Array(N);
    for (let i = 0; i < N; i++) y[i] = f[i] - mean;

    const step = Math.min(...durs) / (3 * T); // 周波数の幾何級数ステップ
    const freqs = [];
    for (let fr = 1 / pMax; fr <= 1 / pMin; fr *= 1 + step) freqs.push(fr);

    const power = new Float64Array(freqs.length);
    const best = { power: -Infinity };
    const cw = new Float64Array(2 * nb + 1), cy = new Float64Array(2 * nb + 1);
    const bw = new Float64Array(nb), by = new Float64Array(nb);
    const t0ref = t[0];

    for (let k = 0; k < freqs.length; k++) {
      const fr = freqs[k], P = 1 / fr;
      bw.fill(0); by.fill(0);
      for (let i = 0; i < N; i++) {
        let ph = (t[i] - t0ref) * fr;
        ph -= Math.floor(ph);
        const b = Math.min(nb - 1, (ph * nb) | 0);
        bw[b] += 1; by[b] += y[i];
      }
      cw[0] = 0; cy[0] = 0;
      for (let j = 0; j < 2 * nb; j++) {
        cw[j + 1] = cw[j] + bw[j % nb];
        cy[j + 1] = cy[j] + by[j % nb];
      }
      let pk = 0;
      for (const d of durs) {
        const q = d / P;
        if (q > 0.25) continue;
        const w = Math.max(1, Math.round(q * nb));
        for (let s = 0; s < nb; s++) {
          const n = cw[s + w] - cw[s];
          if (n < 3 || n > N - 3) continue;
          const sy = cy[s + w] - cy[s];
          if (sy >= 0) continue; // 減光のみ
          const r = n / N;
          const pw = (sy * sy) / (N * r * (1 - r));
          if (pw > pk) {
            pk = pw;
            if (pw > best.power) {
              best.power = pw; best.period = P; best.duration = w / nb * P;
              best.t0 = t0ref + ((s + w / 2) / nb) * P;
              best.depth = -sy / n * (N / (N - n));
              best.nIn = n;
            }
          }
        }
      }
      power[k] = pk;
    }
    // SDE（ピークの突出度）
    let m = 0, s2 = 0;
    for (let k = 0; k < power.length; k++) m += power[k];
    m /= power.length;
    for (let k = 0; k < power.length; k++) s2 += (power[k] - m) ** 2;
    const sd = Math.sqrt(s2 / power.length);
    best.sde = sd > 0 ? (best.power - m) / sd : 0;
    best.t0 = refineT0(t, best.t0, best.period);
    return { freqs, power, best };
  }

  function refineT0(t, t0, P) {
    // t0 を観測期間の最初の周期内に寄せる
    const k = Math.floor((t0 - t[0]) / P);
    return t0 - k * P;
  }

  function phaseOf(t, t0, P) {
    let ph = (t - t0) / P + 0.5;
    ph -= Math.floor(ph);
    return ph - 0.5; // -0.5〜0.5、0 がトランジット中心
  }

  // 6. 検出の簡易検証
  function vet(t, f, best) {
    const P = best.period, t0 = best.t0, D = best.duration;
    const half = D / 2 / P;
    const inT = [], outT = [], odd = [], even = [], sec = [];
    const epochs = new Set();
    for (let i = 0; i < t.length; i++) {
      const ph = phaseOf(t[i], t0, P);
      const ep = Math.round((t[i] - t0) / P);
      if (Math.abs(ph) < half) {
        inT.push(f[i]); epochs.add(ep);
        (ep % 2 === 0 ? even : odd).push(f[i]);
      } else if (Math.abs(ph) > 2 * half) {
        outT.push(f[i]);
        if (Math.abs(Math.abs(ph) - 0.5) < half) sec.push(f[i]);
      }
    }
    const base = median(outT);
    const sigma = mad(outT);
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const depth = base - mean(inT);
    const snr = depth / (sigma / Math.sqrt(inT.length));
    const dOdd = odd.length ? base - mean(odd) : NaN;
    const dEven = even.length ? base - mean(even) : NaN;
    const eOE = sigma * Math.sqrt(1 / Math.max(odd.length, 1) + 1 / Math.max(even.length, 1));
    const dSec = sec.length ? base - mean(sec) : 0;
    const secSig = sec.length ? dSec / (sigma / Math.sqrt(sec.length)) : 0;

    const perT = perTransitDepths(t, f, best, base);
    // v1.9: 奇数回と偶数回の差は、点ごとのばらつきだけでなく「1回ごとの深さのばらつき」とも比べる。
    // 深くてS/Nの高い減光では、わずかな装置のむらだけで3σを超え、本物を食連星と誤ることがあった
    const eScat = (k) => { const a = perT.list.filter((x) => Math.abs(x.epoch % 2) === k).map((x) => x.depth); if (a.length < 3) return 0; const u = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - u) ** 2, 0) / (a.length - 1) / a.length); };
    const red = redNoise(t, f, best, base, sigma);
    // v2.0: 減光が数回しかないと回ごとのばらつきを測れないので、ゆっくりした雑音の大きさとも比べる
    const nOE = (k) => Math.max(1, perT.list.filter((x) => Math.abs(x.epoch % 2) === k).length);
    const eRed = isFinite(red) ? red * Math.sqrt(1 / nOE(0) + 1 / nOE(1)) : 0;
    const oddEvenSig = Math.abs(dOdd - dEven) / Math.max(eOE, eRed, Math.hypot(eScat(0), eScat(1)));
    const snrRed = isFinite(red) ? depth / Math.max(red / Math.sqrt(epochs.size), sigma / Math.sqrt(inT.length)) : NaN;
    // v2.0: ゆっくりした雑音も考えた、位相0.5の減光の有意さ
    const secSigR = sec.length && isFinite(red) ? dSec / Math.max(sigma / Math.sqrt(sec.length), red / Math.sqrt(Math.max(epochs.size, 1))) : secSig;
    const sec2 = secondaryScan(t, f, best, base, sigma, isFinite(red) ? red : 0);

    const flags = [];
    if (snrRed < 7) flags.push(`ゆっくりした雑音を考えに入れると信号が弱い（S/N ${snrRed.toFixed(1)}）：雑音の可能性`);
    if (sec2 && sec2.sig > 6 && sec2.depth > 0.1 * depth && Math.abs(Math.abs(sec2.phase) - 0.5) > half) flags.push(`位相${sec2.phase.toFixed(2)}にも減光（${Math.round(sec2.depth * 1e6)} ppm、${sec2.sig.toFixed(1)}σ）：だ円軌道の食連星か、雑音の可能性`);
    if (epochs.size < 3) flags.push("減光が観測期間中に3回未満");
    if (depth > 0.03) flags.push("深すぎる（3%超）：食連星の可能性");
    if (isFinite(oddEvenSig) && oddEvenSig > 3) flags.push("奇数回と偶数回で深さが違う：食連星の可能性（周期が2倍かも）");
    if (secSig > 3) flags.push("位相0.5にも減光（二次食）：食連星の可能性");
    if (D / P > 0.15) flags.push("周期に比べて継続時間が長すぎる");

    const shape = shapeTest(t, f, best);
    if (shape.waveLike) flags.push("形が波型（正弦波の方が箱型よりよく合う）：変光星の可能性");
    if (shape.ootVar) flags.push("トランジット以外の時間でも周期的に明るさが変化");
    if (perT.dominated) flags.push("1回の減光だけが極端に深い：ノイズや装置の異常の可能性");

    return { depth, snr, sigma, nTransits: epochs.size, oddEvenSig, secSig, secSigR, dOdd, dEven, dSec, snrRed, sec2,
      shape, perTransit: perT, flags };
  }

  // v1.9: 減光と同じ長さの区間の平均が、減光以外の時間にどれだけばらつくか（赤い雑音を含む、1回分の深さの誤差）
  function redNoise(t, f, best, base, sigma) {
    const P = best.period, D = best.duration, w = [];
    for (let i = 0; i < t.length;) {
      const a = t[i]; let s = 0, n = 0, hit = false, last = a;
      while (i < t.length && t[i] < a + D) { if (Math.abs(phaseOf(t[i], best.t0, P)) * P < D) hit = true; s += f[i]; n++; last = t[i]; i++; }
      if (!hit && n >= 3 && last - a > 0.6 * D) w.push(s / n - base);
    }
    return w.length >= 15 ? mad(Float64Array.from(w)) : NaN;
  }
  // v1.9: 位相0.5以外も含めて、主な減光の次に深い減光を探す（だ円軌道の食連星の副食は位相0.5に来ない）
  function secondaryScan(t, f, best, base, sigma, red) {
    const P = best.period, D = best.duration, q = D / P;
    if (q > 0.12) return null;
    const nb = Math.round(4 / q), s = new Float64Array(nb), n = new Float64Array(nb), ev = Array.from({ length: nb }, () => new Set());
    for (let i = 0; i < t.length; i++) {
      const x = (t[i] - best.t0) / P, k = Math.min(nb - 1, ((x - Math.floor(x)) * nb) | 0);
      s[k] += base - f[i]; n[k]++; ev[k].add(Math.floor(x));
    }
    let out = null;
    for (let k = 6; k + 4 <= nb - 6; k++) { // 主な減光の前後1.5倍の範囲は除く
      let a = 0, c = 0; const e = new Set();
      for (let j = k; j < k + 4; j++) { a += s[j]; c += n[j]; ev[j].forEach((v) => e.add(v)); }
      if (c < 5 || e.size < 2) continue;
      const d = a / c, sig = d / Math.max(sigma / Math.sqrt(c), red / Math.sqrt(e.size));
      if (!out || sig > out.sig) { let ph = (k + 2) / nb; if (ph > 0.5) ph -= 1; out = { phase: ph, depth: d, sig }; }
    }
    return out;
  }

  // ---------- 台形の当てはめと周期の追い込み（v2.0） ----------
  // BLS の継続時間は「箱の幅」で、減光の全体の長さより短めに出る。台形を当てはめて、全体の長さ T14 と、底の平らな部分の割合 q を測る
  //   q が大きい＝U字・箱型、q が 0 に近い＝V字（かすめる食）
  const trapW = (x, T14, q) => { const a = T14 / 2, b = a * q; return x >= a ? 0 : x <= b ? 1 : (a - x) / (a - b); };
  function trapFit(t, f, best) {
    const P = best.period, D = best.duration, win = Math.min(2 * D, P / 2), nb = 60;
    const s = new Float64Array(nb), n = new Float64Array(nb), xs = new Float64Array(nb);
    for (let i = 0; i < t.length; i++) {
      const x = phaseOf(t[i], best.t0, P) * P;
      if (Math.abs(x) >= win) continue;
      const k = Math.min(nb - 1, ((x + win) / (2 * win) * nb) | 0);
      s[k] += f[i]; n[k]++; xs[k] += x;
    }
    for (let k = 0; k < nb; k++) if (n[k]) { s[k] /= n[k]; xs[k] /= n[k]; }
    const fits = [];
    for (let a = 0; a <= 30; a++) for (let b = 0; b <= 9; b++) for (let c = -4; c <= 4; c++) {
      const T14 = D * (0.7 + 0.05 * a), q = b / 10, sh = c * 0.05 * D;
      if (T14 / 2 > 0.9 * win) continue;
      let w = 0, sw = 0, sww = 0, sy = 0, swy = 0, syy = 0;
      for (let k = 0; k < nb; k++) if (n[k]) {
        const m = trapW(Math.abs(xs[k] - sh), T14, q), y = s[k] - 1;
        w += n[k]; sw += n[k] * m; sww += n[k] * m * m; sy += n[k] * y; swy += n[k] * m * y; syy += n[k] * y * y;
      }
      const det = w * sww - sw * sw;
      if (!(det > 0)) continue;
      const A = (w * swy - sw * sy) / det, B = (sy - A * sw) / w; // y = B + A m（減光なら A<0）
      fits.push({ T14, q, shift: sh, depth: -A, base: 1 + B, chi: syy - A * swy - B * sy });
    }
    if (!fits.length) return null;
    const min = (g) => g.reduce((a, b) => (b.chi < a.chi ? b : a), { chi: Infinity });
    const o = min(fits);
    if (!(o.depth > 0)) return null;
    // 点のばらつき。形が台形に合わない分も誤差に入れる
    let v = 0, nn = 0, used = 0;
    for (let i = 0; i < t.length; i++) {
      const x = phaseOf(t[i], best.t0, P) * P;
      if (Math.abs(x) < win) { v += (f[i] - o.base + o.depth * trapW(Math.abs(x - o.shift), o.T14, o.q)) ** 2; nn++; }
    }
    for (let k = 0; k < nb; k++) if (n[k]) used++;
    const s2 = Math.max(v / Math.max(nn - 5, 1), o.chi / Math.max(used - 5, 1));
    const dchiV = (min(fits.filter((x) => x.q >= 0.5)).chi - o.chi) / s2; // U字に比べて、どれだけV字のほうが合うか
    return { T14: o.T14, q: o.q, shift: o.shift, depth: o.depth, base: o.base, dchiV, vShape: o.q <= 0.2 && dchiV > 25 };
  }
  // 周期と T0 を、台形を使って細かく決め直す。BLS の周期の刻みは粗く、1セクターでも1周あたり数分ずれることがあった
  function refineEphemeris(t, f, best) {
    const T = t[t.length - 1] - t[0], D = best.duration;
    let P = best.period, t0 = best.t0, tr = trapFit(t, f, best);
    if (!tr) return best;
    const eps = new Set(); for (let i = 0; i < t.length; i++) if (Math.abs(phaseOf(t[i], t0, P)) * P < D / 2) eps.add(Math.round((t[i] - t0) / P));
    if (eps.size < 3) return best;
    const ep0 = Math.round([...eps].reduce((a, b) => a + b, 0) / eps.size); // 周期とT0の誤差が絡まないよう、真ん中の回を基準にする
    let c0 = t0 + ep0 * P, dP = 0.7 * D * P / T, dT = 0.4 * D;
    for (let pass = 0; pass < 4; pass++) {
      const xs = [], es = [], ys = [];
      for (let i = 0; i < t.length; i++) {
        const e = Math.round((t[i] - c0) / P), x = t[i] - c0 - e * P;
        if (Math.abs(x) < Math.min(2 * D, P / 2)) { xs.push(x); es.push(e); ys.push(f[i]); }
      }
      let b = { chi: Infinity };
      for (let i = -15; i <= 15; i++) for (let j = -10; j <= 10; j++) {
        const a = i / 15 * dP, c = j / 10 * dT; let chi = 0;
        for (let k = 0; k < xs.length; k++) { const r = ys[k] - tr.base + tr.depth * trapW(Math.abs(xs[k] - c - es[k] * a), tr.T14, tr.q); chi += r * r; }
        if (chi < b.chi) b = { chi, a, c };
      }
      P += b.a; c0 += b.c; dP /= 4; dT /= 4;
      tr = trapFit(t, f, { ...best, period: P, t0: c0 }) || tr;
    }
    return { ...best, period: P, t0: refineT0(t, c0, P) };
  }

  // 継続時間も変えながら、周期を決め直す。探索が短すぎる箱を選ぶと、正しい周期では箱の外に出た減光が数えられず、
  // かえって信号が弱く見えて、ずれた周期のまま残っていた（例：TIC 250985987 は本当の3.2時間を1.5時間とし、周期が0.3%ずれた）。
  // 台形で測った長さが箱の1.6倍を超えるときだけ調べ、今の値より信号が5%以上はっきりするときだけ置きかえる
  function refineDuration(t, f, start, durs, now) {
    const keepRed = (v) => !(isFinite(now.snrRed) && v.snrRed < 0.9 * now.snrRed); // ゆっくりした雑音を拾って長くなっただけのものは採らない
    let out = null, top = 1.05 * now.snr;
    for (const d of durs) {
      if (d < 0.5 * start.duration || d > 2.7 * start.duration || d > 0.2 * start.period) continue;
      const b = refineEphemeris(t, f, { ...start, duration: d }), v = vet(t, f, b);
      if (v.snr > top && keepRed(v) && v.nTransits >= now.nTransits) { out = { best: { ...b }, v }; top = v.snr; }
    }
    return out;
  }

  // 奇数回と偶数回で、減光の時刻がずれていないか。よく似た2つの星がだ円軌道で回る食連星を半分の周期で折りたたむと、
  // 深さはほぼ同じでも、時刻が1回おきにずれる（例：TIC 270404572 は31分）。惑星では起こらない
  // 1回ごとに台形の中心を測り、「一定の周期＋1回おきのずれ」を当てはめる。誤差は1回ごとの時刻のばらつきから求める
  function parityTiming(t, f, best) {
    const P = best.period, t0 = best.t0, tr = trapFit(t, f, best);
    if (!tr) return null;
    const win = Math.min(1.2 * tr.T14, P / 2), lim = Math.min(0.5 * tr.T14, P / 4), by = new Map();
    for (let i = 0; i < t.length; i++) {
      const e = Math.round((t[i] - t0) / P), x = t[i] - t0 - e * P;
      if (Math.abs(x) < win) { if (!by.has(e)) by.set(e, []); by.get(e).push([x, f[i]]); }
    }
    const step = lim / 40, want = 2 * win / (10 / 1440);
    let ev = [];
    for (const [e, pts] of by) {
      if (pts.length < 0.7 * want) continue; // 途中で切れた減光は、中心がずれて測られる
      const chi = [];
      for (let j = -40; j <= 40; j++) {
        let n = 0, sm = 0, smm = 0, sy = 0, smy = 0, syy = 0;
        for (const [x, y0] of pts) { const m = trapW(Math.abs(x - j * step), tr.T14, tr.q), y = y0 - 1; n++; sm += m; smm += m * m; sy += y; smy += m * y; syy += y * y; }
        const det = n * smm - sm * sm, A = det > 0 ? (n * smy - sm * sy) / det : 0;
        chi.push(A < 0 ? syy - A * smy - (sy - A * sm) / n * sy : Infinity);
      }
      let k = 0; for (let j = 1; j < chi.length; j++) if (chi[j] < chi[k]) k = j;
      if (k < 1 || k > 79 || !isFinite(chi[k - 1] + chi[k] + chi[k + 1])) continue;
      const d = chi[k - 1] - 2 * chi[k] + chi[k + 1];
      ev.push([e, (k - 40 + (d > 0 ? 0.5 * (chi[k - 1] - chi[k + 1]) / d : 0)) * step]);
    }
    for (let pass = 0; ; pass++) {
      const nOdd = ev.filter((x) => x[0] % 2).length, n = ev.length;
      if (nOdd < 3 || n - nOdd < 3 || n < 7) return null;
      const m = ev.reduce((a, x) => a + x[0], 0) / n, rows = ev.map(([e]) => [1, e - m, e % 2 ? 0.5 : -0.5]);
      const { coef } = lstsq(rows, ev.map((x) => x[1])), res = ev.map((x, i) => x[1] - rows[i].reduce((a, v, j) => a + v * coef[j], 0));
      const mdv = mad(Float64Array.from(res)), keep = ev.filter((x, i) => Math.abs(res[i]) <= Math.max(5 * mdv, step));
      if (pass < 2 && keep.length < n) { ev = keep; continue; }
      const s = Math.max(Math.sqrt(res.reduce((a, x) => a + x * x, 0) / (n - 3)), step / 4);
      const err = s * Math.sqrt(1 / nOdd + 1 / (n - nOdd));
      return { diffMin: coef[2] * 1440, errMin: err * 1440, sig: Math.abs(coef[2]) / err, nOdd, nEven: n - nOdd };
    }
  }

  // 線形最小二乗（小さな正規方程式をガウス消去で解く）
  function lstsq(rows, y) {
    const m = rows[0].length;
    const A = Array.from({ length: m }, () => new Float64Array(m + 1));
    for (let i = 0; i < y.length; i++) {
      const r = rows[i];
      for (let a = 0; a < m; a++) {
        for (let b = 0; b < m; b++) A[a][b] += r[a] * r[b];
        A[a][m] += r[a] * y[i];
      }
    }
    for (let c = 0; c < m; c++) {
      let p = c;
      for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]];
      if (Math.abs(A[c][c]) < 1e-300) continue;
      for (let r = 0; r < m; r++) if (r !== c) {
        const k = A[r][c] / A[c][c];
        for (let q = c; q <= m; q++) A[r][q] -= k * A[c][q];
      }
    }
    const coef = A.map((row, i) => row[m] / row[i]);
    let chi2 = 0;
    for (let i = 0; i < y.length; i++) {
      let mdl = 0;
      for (let a = 0; a < m; a++) mdl += coef[a] * rows[i][a];
      chi2 += (y[i] - mdl) ** 2;
    }
    return { coef, chi2 };
  }

  // 箱型（トランジット）と波型（正弦波：周期 P と P/2）のどちらが合うか
  function shapeTest(t, f, best) {
    const P = best.period, t0 = best.t0, half = best.duration / 2 / P;
    const y = Array.from(f);
    const ph = Array.from(t, (x) => phaseOf(x, t0, P));
    const null0 = lstsq(ph.map(() => [1]), y).chi2;
    const box = lstsq(ph.map((p) => [1, Math.abs(p) < half ? 1 : 0]), y).chi2;
    const s1 = lstsq(ph.map((p) => [1, Math.cos(2 * Math.PI * p), Math.sin(2 * Math.PI * p)]), y).chi2;
    const s2 = lstsq(ph.map((p) => [1, Math.cos(4 * Math.PI * p), Math.sin(4 * Math.PI * p)]), y).chi2;
    const sin = Math.min(s1, s2);
    const gainBox = null0 - box, gainSin = null0 - sin;
    const ratio = gainBox > 0 ? gainSin / gainBox : Infinity;

    // トランジット外を 20 区間に分けた平均のばらつき
    const nb = 20, s = new Float64Array(nb), n = new Float64Array(nb);
    for (let i = 0; i < y.length; i++) {
      if (Math.abs(ph[i]) < 2 * half) continue;
      const k = Math.min(nb - 1, Math.floor((ph[i] + 0.5) * nb));
      s[k] += y[i]; n[k]++;
    }
    const means = [], errs = [];
    const sig = mad(Float64Array.from(y));
    for (let k = 0; k < nb; k++) if (n[k] >= 5) { means.push(s[k] / n[k]); errs.push(sig / Math.sqrt(n[k])); }
    const mu = means.reduce((a, b) => a + b, 0) / Math.max(means.length, 1);
    let chi = 0, rms = 0;
    means.forEach((m, i) => { chi += ((m - mu) / errs[i]) ** 2; rms += (m - mu) ** 2; });
    rms = Math.sqrt(rms / Math.max(means.length, 1));
    const chiRed = chi / Math.max(means.length - 1, 1);
    const ootVar = chiRed > 4 && rms > 0.25 * Math.max(best.depth, 1e-9);
    return { waveLike: ratio > 0.8, sinOverBox: ratio, ootRms: rms, ootChiRed: chiRed, ootVar };
  }

  // 1回ごとの減光の深さ
  function perTransitDepths(t, f, best, base) {
    const P = best.period, t0 = best.t0, half = best.duration / 2;
    const map = new Map();
    for (let i = 0; i < t.length; i++) {
      const ep = Math.round((t[i] - t0) / P);
      if (Math.abs(t[i] - (t0 + ep * P)) < half) {
        if (!map.has(ep)) map.set(ep, []);
        map.get(ep).push(f[i]);
      }
    }
    const list = [...map.entries()].sort((a, b) => a[0] - b[0])
      .map(([ep, a]) => ({ epoch: ep, n: a.length, depth: base - a.reduce((x, y) => x + y, 0) / a.length }));
    const ds = list.map((x) => x.depth).sort((a, b) => b - a);
    const total = ds.reduce((a, b) => a + Math.max(b, 0), 0);
    const dominated = ds.length >= 3 && total > 0 && Math.max(ds[0], 0) / total > 0.5;
    return { list, dominated };
  }

  // 折りたたんだ光度曲線を区間平均した数値（AI に渡す用）
  function foldSummary(t, f, best, nb, win) {
    const P = best.period, t0 = best.t0;
    const s = new Float64Array(nb), n = new Float64Array(nb);
    for (let i = 0; i < t.length; i++) {
      const p = phaseOf(t[i], t0, P);
      if (Math.abs(p) >= win) continue;
      const k = Math.min(nb - 1, Math.floor((p + win) / (2 * win) * nb));
      s[k] += f[i]; n[k]++;
    }
    const out = [];
    for (let k = 0; k < nb; k++) out.push({ x: -win + (k + 0.5) * 2 * win / nb, v: n[k] ? s[k] / n[k] : NaN, n: n[k] });
    return out;
  }

  // 光の重心のずれ（減光中に像の中心が動くか）
  function centroidTest(time, flux, quality, c1, c2, best) {
    if (!c1 || !c2) return null;
    const P = best.period, t0 = best.t0, half = best.duration / 2;
    const res = {};
    for (const [name, c] of [["col", c1], ["row", c2]]) {
      const inn = [], near = [];
      for (let i = 0; i < time.length; i++) {
        if (!isFinite(time[i]) || !isFinite(c[i]) || !isFinite(flux[i]) || (quality && quality[i] !== 0)) continue;
        const ep = Math.round((time[i] - t0) / P);
        const dtc = Math.abs(time[i] - (t0 + ep * P));
        if (dtc < half) inn.push(c[i]);
        else if (dtc > 1.5 * half && dtc < 4 * half) near.push(c[i]);
      }
      if (inn.length < 5 || near.length < 10) return null;
      const mi = inn.reduce((a, b) => a + b, 0) / inn.length;
      const mn = near.reduce((a, b) => a + b, 0) / near.length;
      const sd = mad(Float64Array.from(near));
      const err = sd * Math.sqrt(1 / inn.length + 1 / near.length);
      res[name] = { shift: mi - mn, sig: err > 0 ? Math.abs(mi - mn) / err : 0 };
    }
    res.maxSig = Math.max(res.col.sig, res.row.sig);
    res.shiftArcsec = Math.hypot(res.col.shift, res.row.shift) * 21;
    return res;
  }

  // ---------- 変光星の検出（ロム・スカーグル法に近い周期解析） ----------
  // 規格化だけした（ゆっくりした変動を除く前の）データで、正弦波の当てはまりを周波数ごとに調べる
  function periodogram(t, f, fmin, fmax, df) {
    const N = t.length;
    let mean = 0;
    for (let i = 0; i < N; i++) mean += f[i];
    mean /= N;
    const y = Float64Array.from(f, (v) => v - mean);
    const nf = Math.floor((fmax - fmin) / df) + 1;
    const amp = new Float64Array(nf), freqs = new Float64Array(nf);
    const c = new Float64Array(N), s = new Float64Array(N), cd = new Float64Array(N), sd = new Float64Array(N);
    const tt = Float64Array.from(t, (x) => x - t[0]);
    const reset = (fr) => { for (let i = 0; i < N; i++) { const a = 2 * Math.PI * fr * tt[i]; c[i] = Math.cos(a); s[i] = Math.sin(a); } };
    for (let i = 0; i < N; i++) { const a = 2 * Math.PI * df * tt[i]; cd[i] = Math.cos(a); sd[i] = Math.sin(a); }
    reset(fmin);
    for (let k = 0; k < nf; k++) {
      const fr = fmin + k * df;
      if (k % 500 === 0) reset(fr); // 誤差の蓄積を防ぐ
      let C = 0, S = 0;
      for (let i = 0; i < N; i++) {
        C += y[i] * c[i]; S += y[i] * s[i];
        const cn = c[i] * cd[i] - s[i] * sd[i];
        s[i] = s[i] * cd[i] + c[i] * sd[i]; c[i] = cn;
      }
      freqs[k] = fr; amp[k] = 2 * Math.sqrt(C * C + S * S) / N;
    }
    return { freqs, amp };
  }

  // v2.1: 等間隔のマス目にそろえたデータなので、FFTで一度に計算する（刻みは 1/(5T) 以下）
  function fftPeriodogram(t, f, fmin, fmax) {
    const N = t.length, G = Math.floor((t[N - 1] - t[0]) / DT) + 1;
    let n = 1; while (n < 5 * G) n <<= 1;
    const re = new Float64Array(n), im = new Float64Array(n);
    let mean = 0; for (let i = 0; i < N; i++) mean += f[i]; mean /= N;
    for (let i = 0; i < N; i++) re[Math.floor((t[i] - t[0]) / DT)] += f[i] - mean;
    fft(re, im);
    const df = 1 / (n * DT), k0 = Math.ceil(fmin / df), k1 = Math.min(n / 2 - 1, Math.floor(fmax / df));
    const freqs = new Float64Array(k1 - k0 + 1), amp = new Float64Array(k1 - k0 + 1);
    for (let k = k0; k <= k1; k++) { freqs[k - k0] = k * df; amp[k - k0] = 2 * Math.hypot(re[k], im[k]) / N; }
    return { freqs, amp };
  }

  function variability(t, f) {
    const T = t[t.length - 1] - t[0];
    const fmin = 1 / Math.min(10, T / 2.5), fmax = 48; // 30分〜10日
    const pg = fftPeriodogram(t, f, fmin, fmax);
    let kb = 0;
    for (let k = 1; k < pg.amp.length; k++) if (pg.amp[k] > pg.amp[kb]) kb = k;
    // ピーク付近を細かく
    const fine = periodogram(t, f, Math.max(fmin, pg.freqs[kb] - 1 / (5 * T)), pg.freqs[kb] + 1 / (5 * T), 1 / (100 * T));
    let kf = 0;
    for (let k = 1; k < fine.amp.length; k++) if (fine.amp[k] > fine.amp[kf]) kf = k;
    const P = 1 / fine.freqs[kf];
    const noise = median(pg.amp);
    const snr = fine.amp[kf] / noise;
    // その周期で折りたたんで、山と谷の差（全振幅）と極小の時刻を求める
    const nb = 50, bs = new Float64Array(nb), bn = new Float64Array(nb);
    for (let i = 0; i < t.length; i++) {
      let ph = (t[i] - t[0]) / P; ph -= Math.floor(ph);
      const k = Math.min(nb - 1, (ph * nb) | 0); bs[k] += f[i]; bn[k]++;
    }
    const prof = [];
    for (let k = 0; k < nb; k++) prof.push(bn[k] ? bs[k] / bn[k] : NaN);
    // 3区間の移動平均で山と谷を拾う
    const sm = prof.map((_, k) => { let s = 0, n = 0; for (const d of [-1, 0, 1]) { const v = prof[(k + d + nb) % nb]; if (isFinite(v)) { s += v; n++; } } return n ? s / n : NaN; });
    let kmax = 0, kmin = 0;
    sm.forEach((v, k) => { if (v > sm[kmax]) kmax = k; if (v < sm[kmin]) kmin = k; });
    const ptp = sm[kmax] - sm[kmin];
    const ampMag = 2.5 * Math.log10(sm[kmax] / sm[kmin]);
    const epochMin = t[0] + ((kmin + 0.5) / nb) * P;
    const epochMax = t[0] + ((kmax + 0.5) / nb) * P; // v1.7: 変光星の差分画像に使う
    const isVar = ptp >= 0.005 && snr >= 10;
    return {
      isVar, period: P, semiAmp: fine.amp[kf], ptp, ampMag, snr, epochMin, epochMax,
      profile: prof, pg: { freqs: pg.freqs, amp: pg.amp },
    };
  }

  // 変光の型のおおまかな推定（あくまで目安）
  function guessType(v, teff, bls, vet) {
    const P = v.period, A = v.ptp;
    const ebLike = vet && vet.depth > 0.01 && !vet.shape.waveLike;
    if (ebLike) return "食連星（EA/EB）?";
    if (A > 0.2 && P > 0.2 && P < 1.2) return "こと座RR型（RRAB/RRC）?";
    if (P < 0.3 && teff > 6300) return "たて座δ型（DSCT）?";
    if (A > 0.02 && P > 0.1 && P < 0.6) return "接触連星（EW、公転周期は2倍）? または楕円体変光";
    if (P >= 0.3 && P < 3.5 && teff > 6600 && teff < 7600) return "かじき座γ型（GDOR）?";
    if (P >= 0.5 && (!teff || teff < 6600)) return "自転変光（ROT/BY、黒点）?";
    return "不明（周期的変光）";
  }

  // ---------- 恒星の大きさ・密度から見た妥当性（v1.4） ----------
  // 円軌道・恒星の中心を横切る場合の継続時間と、軌道半径／恒星半径を求める
  // rStar: 太陽半径、logg: cgs（0 や欠損は「不明」として扱う）
  const DUR_GRID_H = [0.75, 1, 1.5, 2, 3, 4, 6, 8];
  function physicalCheck(best, rStar, logg, trap) {
    const out = { flags: [], expDurH: NaN, aOverR: NaN, ratio: NaN };
    const P = best.period, Dh = best.duration * 24;
    if (Dh >= DUR_GRID_H[DUR_GRID_H.length - 1] * 0.9) out.flags.push("継続時間が探索範囲の上限（8時間）付近：ゆっくりした変動の取り残しの可能性");
    if (Dh <= DUR_GRID_H[0] * 1.1 && P < 1) out.flags.push("継続時間が探索範囲の下限付近：本当はもっと短い（周期の取り違え・ノイズ）可能性");
    if (!(rStar > 0)) { out.note = "恒星の半径が不明のため、継続時間の検査は省略"; return out; }
    if (!(logg > 0.5)) {
      // logg が欠けていても、重めの質量（3太陽質量）を仮定して「軌道が恒星の内側」になるかだけは調べる
      const aR = Math.cbrt(3 * Math.pow(P / 365.25, 2)) * 215.03 / rStar;
      out.aOverR = aR;
      if (aR < 1.5) out.flags.push(`この周期の軌道は恒星（半径${rStar.toFixed(1)}太陽半径）の内側か表面すれすれ：別の星の減光か、恒星の値の誤り`);
      out.note = "logg が不明のため、継続時間の検査は省略";
      return out;
    }
    const M = Math.pow(10, logg - 4.438) * rStar * rStar;           // 太陽質量
    const aAU = Math.cbrt(M * Math.pow(P / 365.25, 2));               // ケプラーの第3法則
    const aOverR = aAU * 215.03 / rStar;
    out.aOverR = aOverR; out.mass = M;
    if (aOverR < 1.5) {
      out.flags.push(`この周期の軌道は恒星（半径${rStar.toFixed(1)}太陽半径）の内側か表面すれすれ：別の星の減光か、恒星の値の誤り`);
      return out;
    }
    // v2.0: 台形で測れていれば、減光の始まりから終わりまで（T14）どうしを比べる。なければ、これまでどおりBLSの箱の幅を使う
    const T14 = trap && trap.T14 > 0 ? trap.T14 * 24 : NaN, k = isFinite(T14) ? Math.sqrt(Math.min(trap.depth, 0.25)) : 0;
    out.obsDurH = isFinite(T14) ? T14 : Dh;
    out.expDurH = P / Math.PI * Math.asin(Math.min(1, (1 + k) / aOverR)) * 24;
    out.ratio = out.obsDurH / out.expDurH;
    // しきい値 1.8：BLS の継続時間は 0.75/1/1.5/2/3… 時間の飛び飛びで、恒星の値にも誤差があるため余裕をもたせる
    if (out.ratio > 1.8) out.flags.push(`継続時間が恒星の密度から期待される値（約${out.expDurH.toFixed(1)}時間）の${out.ratio.toFixed(1)}倍：大きい別の星の減光か、恒星の値の誤り`);
    else if (out.ratio < 0.4) out.flags.push(`継続時間が期待値（約${out.expDurH.toFixed(1)}時間）の${out.ratio.toFixed(2)}倍しかない：かすめる食（V字）か、別の星の減光の可能性`);
    return out;
  }

  // ---------- v2.1: 速いしくみ ----------
  // 並べ替えた窓を1点ずつ更新する移動中央値（毎回並べ替え直すより速い。結果は同じ）
  function runningMedian(t, f, half) {
    const n = t.length, out = new Float64Array(n), w = new Float64Array(n + 1);
    let m = 0, lo = 0, hi = 0;
    const find = (v) => { let a = 0, b = m; while (a < b) { const c = (a + b) >> 1; w[c] < v ? (a = c + 1) : (b = c); } return a; };
    for (let i = 0; i < n; i++) {
      while (hi < n && t[hi] <= t[i] + half) { const k = find(f[hi]); w.copyWithin(k + 1, k, m); w[k] = f[hi]; m++; hi++; }
      while (t[lo] < t[i] - half) { const k = find(f[lo]); w.copyWithin(k, k + 1, m); m--; lo++; }
      out[i] = m % 2 ? w[m >> 1] : 0.5 * (w[m / 2 - 1] + w[m / 2]);
    }
    return out;
  }
  // 複素FFT（長さは2のべき乗）
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b;
      if (i < j) { let x = re[i]; re[i] = re[j]; re[j] = x; x = im[i]; im[i] = im[j]; im[j] = x; }
    }
    const C = new Float64Array(n / 2), S = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { C[i] = Math.cos(2 * Math.PI * i / n); S[i] = -Math.sin(2 * Math.PI * i / n); }
    for (let len = 2; len <= n; len <<= 1) {
      const h = len >> 1, st = n / len;
      for (let i = 0; i < n; i += len) for (let j = 0, k = 0; j < h; j++, k += st) {
        const a = i + j, b = a + h, x = re[b] * C[k] - im[b] * S[k], y = re[b] * S[k] + im[b] * C[k];
        re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
      }
    }
  }

  // ---------- v2.1: 周期的な減光の探索（TESSの公式パイプラインと同じ考え方の MES） ----------
  // 光度曲線を10分の等間隔のマス目に置き、「ここから継続時間Dだけ減光した」としたときのS/Nを、すべての時刻で先に計算しておく。
  // 雑音の大きさは時刻ごと・継続時間ごとに測るので、迷光などで荒れた日や、ゆっくりした雑音に引きずられない。
  // そのあと、周期ごとに足し合わせる（MES = Σ num / √Σ den）
  const DT = 10 / 1440;
  function makeEvents(t, f, durs) {
    const t00 = t[0], G = Math.floor((t[t.length - 1] - t00) / DT) + 1;
    const y = new Float64Array(G), has = new Uint8Array(G);
    for (let i = 0; i < t.length; i++) { const k = Math.min(G - 1, Math.floor((t[i] - t00) / DT)); y[k] = has[k] ? 0.5 * (y[k] + 1 - f[i]) : 1 - f[i]; has[k] = 1; }
    const blockSig = (z, ok, half, step) => { // 場所ごとのばらつき（step ごとに測り、間は直線でつなぐ）
      const nB = Math.ceil(G / step) + 1, s = new Float64Array(nB), out = new Float64Array(G), all = [];
      for (let i = 0; i < G; i++) if (ok[i]) all.push(z[i]);
      const g = mad(all) || 1e-9, gm = median(all);
      for (let b = 0; b < nB; b++) {
        const a = [];
        for (let i = Math.max(0, b * step - half); i < Math.min(G, b * step + half); i++) if (ok[i]) a.push(Math.abs(z[i] - gm));
        s[b] = a.length >= half * 0.4 ? 1.4826 * median(a) : g;
      }
      for (let i = 0; i < G; i++) { const x = i / step, b = Math.floor(x), q = x - b; out[i] = s[b] * (1 - q) + s[Math.min(nB - 1, b + 1)] * q; }
      return { out, g };
    };
    const ns = blockSig(y, has, 108, 36), w = new Float64Array(G);
    for (let i = 0; i < G; i++) if (has[i]) { const s = Math.max(ns.out[i], 0.7 * ns.g); w[i] = 1 / (s * s); }
    return { t00, G, y, has, w, durs, blockSig, sets: durs.map((d) => ({ d, W: Math.max(3, Math.round(d / DT)) })) };
  }
  function prepareEvents(E) {
    const { G, y, w } = E, cw = new Float64Array(G + 1), cy = new Float64Array(G + 1), cn = new Int32Array(G + 1);
    for (let i = 0; i < G; i++) { cw[i + 1] = cw[i] + w[i]; cy[i + 1] = cy[i] + w[i] * y[i]; cn[i + 1] = cn[i] + (w[i] > 0 ? 1 : 0); }
    for (const S of E.sets) {
      const W = S.W, num = new Float64Array(G), den = new Float64Array(G), z = new Float64Array(G), ok = new Uint8Array(G);
      for (let i = 0; i + W <= G; i++) {
        if (cn[i + W] - cn[i] < 0.6 * W) continue; // 半分近く欠けている所は使わない
        num[i] = cy[i + W] - cy[i]; den[i] = cw[i + W] - cw[i]; z[i] = num[i] / Math.sqrt(den[i]); ok[i] = 1;
      }
      // その継続時間での雑音が、点ごとのばらつきだけのときの何倍か（ゆっくりした雑音）。信号そのものは雑音に数えないよう、中央値で測る
      if (!S.beta) { const b = E.blockSig(z, ok, 216, 72), g = Math.max(1, b.g); S.g = g; S.beta = b.out.map((v) => Math.max(g, v)); }
      for (let i = 0; i < G; i++) if (ok[i]) { const b2 = S.beta[i] * S.beta[i]; num[i] /= b2; den[i] /= b2; }
      S.num = num; S.den = den;
    }
  }
  // 足し合わせの計算は WebAssembly（SIMD）で行う。使えない環境では、同じ計算をJavaScriptで行う（結果は同じ、時間は数倍）
  // 元のCのコードは fold.c
  const WASM = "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";
  let kernel = null;
  function getKernel(G) {
    if (kernel && kernel.cap >= G) return kernel;
    const cap = Math.max(G + 64, 5000);
    try {
      if (root.NO_WASM) throw new Error("off");
      const bin = Uint8Array.from(atob(WASM), (c) => c.charCodeAt(0));
      const x = new WebAssembly.Instance(new WebAssembly.Module(bin)).exports, base = 65536, sz = Math.ceil(cap * 4 / 16) * 16;
      const need = base + sz * 4 + 64 - x.memory.buffer.byteLength;
      if (need > 0) x.memory.grow(Math.ceil(need / 65536));
      const mem = x.memory.buffer, at = (i) => base + sz * i;
      kernel = { cap, wasm: true, n2: new Float32Array(mem, at(2), cap), d2: new Float32Array(mem, at(3), cap),
        fold: (H, p) => x.fold(at(0), at(1), at(2), at(3), H, p, at(4)), where: (L, pk) => x.where(at(0), at(1), L, pk) };
    } catch (e) {
      const A = new Float32Array(cap), B = new Float32Array(cap), n2 = new Float32Array(cap), d2 = new Float32Array(cap);
      const val = (s) => { const a = A[s] > 0 ? A[s] : 0; return a * a / (B[s] + 1e-20); };
      kernel = { cap, wasm: false, n2, d2,
        fold(H, p) {
          const L = Math.min(H, Math.ceil(p));
          for (let s = 0; s < L; s++) { A[s] = n2[s]; B[s] = d2[s]; }
          for (let e = 1; ; e++) {
            const b = Math.floor(e * p + 0.5); if (b >= H) break;
            const m = Math.min(L, H - b);
            for (let s = 0; s < m; s++) { A[s] += n2[b + s]; B[s] += d2[b + s]; }
          }
          let pk = 0; for (let s = 0; s < L; s++) { const v = val(s); if (v > pk) pk = v; }
          return pk;
        },
        where(L) { let b = 0, m = -1; for (let s = 0; s < L; s++) { const v = val(s); if (v > m) { m = v; b = s; } } return b; } };
    }
    return kernel;
  }
  function mesSearch(E, pMin, pMax) {
    const { G, sets } = E, T = G * DT, dMin = Math.min(...sets.map((S) => S.d)), K = getKernel(G);
    const step = dMin / (3 * T), nf = Math.floor(Math.log(pMax / pMin) / Math.log(1 + step)) + 1;
    const freqs = new Float64Array(nf), power = new Float64Array(nf);
    for (let k = 0, fr = 1 / pMax; k < nf; k++, fr *= 1 + step) freqs[k] = fr;
    const best = { mes: 0 };
    let bk = null;
    for (const S of sets) {
      // 長い減光ほど、周期も開始時刻も粗く刻んでよい
      const { num, den, W, d } = S, stride = d / dMin, hop = Math.max(1, W >> 2), H = Math.ceil(G / hop);
      for (let i = 0; i < H; i++) { K.n2[i] = num[i * hop]; K.d2[i] = den[i * hop]; }
      let sb = 0;
      for (let x = 0; Math.round(x) < nf; x += stride) {
        const k = Math.round(x), P = 1 / freqs[k];
        if (d / P > 0.2) break;
        const p = P / DT / hop, m = Math.sqrt(K.fold(H, p));
        for (let j = k, e = Math.min(nf, Math.round(x + stride)); j < e; j++) if (m > power[j]) power[j] = m;
        if (m > sb) { sb = m; if (m > best.mes) { best.mes = m; best.period = P; best.duration = W * DT; best.set = S; bk = { p, hop, H }; } }
      }
      if (bk && best.set === S) { K.fold(bk.H, bk.p); best.t0 = E.t00 + (K.where(Math.min(bk.H, Math.ceil(bk.p)), 0) * hop + W / 2) * DT; }
    }
    let m = 0, s2 = 0; for (const v of power) m += v; m /= nf; for (const v of power) s2 += (v - m) ** 2;
    best.sde = s2 > 0 ? (best.mes - m) / Math.sqrt(s2 / nf) : 0;
    return { freqs, power, best };
  }
  // 見つかった信号を1回ごとに分け、1回だけの深い減光でできた「見かけの周期」でないかを確かめる
  function eventList(E, b) {
    const S = b.set, out = [], P = b.period / DT, s0 = (b.t0 - E.t00) / DT - S.W / 2;
    for (let e = Math.ceil(-s0 / P - 0.5); ; e++) {
      const c = Math.round(s0 + e * P); if (c >= E.G) break; if (c < 0) continue;
      if (S.den[c] > 0) out.push({ c, num: S.num[c], den: S.den[c], z: S.num[c] / Math.sqrt(S.den[c]), depth: S.num[c] / S.den[c] });
    }
    let N = 0, D = 0; for (const x of out) { N += x.num; D += x.den; }
    const dep = N / D, n = out.length;
    let top = null, chi = 0;
    for (const x of out) { if (!top || x.z > top.z) top = x; const err2 = 1 / x.den + (0.15 * dep) ** 2; chi += (x.depth - dep) ** 2 / err2; }
    // いちばん強い1回を除いても信号が残るか
    const rest = n > 1 ? (N - top.num) / Math.sqrt(Math.max(D - top.den, 1e-30)) : 0;
    const expect = n > 1 ? dep * Math.sqrt(Math.max(D - top.den, 0)) : 0;
    const nGood = out.filter((x) => x.depth > 0.4 * dep).length;
    // 予定の時刻以外にも、同じくらいはっきりした減光がいくつあるか。多ければ、荒れた部分をたまたま等間隔に拾っただけ
    const zm = Math.max(0.7 * median(out.map((x) => x.z)), 3.5), used = new Uint8Array(E.G);
    for (const x of out) used.fill(1, Math.max(0, x.c - 2 * S.W), Math.min(E.G, x.c + 2 * S.W + 1));
    let others = 0;
    for (let i = 0; i < E.G; i++) if (!used[i] && S.den[i] > 0 && S.num[i] / Math.sqrt(S.den[i]) > zm) { others++; i += 2 * S.W; }
    const even = n > 5 || Math.max(...out.map((x) => x.depth)) < 2.5 * Math.max(Math.min(...out.map((x) => x.depth)), 0) || chi / (n - 1) < 2;
    const real = n >= 2 && rest > 0.5 * expect && rest > 4 && nGood >= Math.max(2, 0.6 * n) && others < (n < 5 ? 2 : n) && even;
    return { list: out, n, nGood, depth: dep, top, rest, others, chiRed: n > 1 ? chi / (n - 1) : 0, real };
  }
  // 信号（または1回だけの減光）の部分を、次の探索から外す
  function maskEvents(E, cs, W) { for (const c of cs) for (let i = Math.max(0, c - (W >> 1) - 1); i < Math.min(E.G, c + W + (W >> 1) + 2); i++) E.w[i] = 0; }
  const MES_MIN = 7.1; // 公式パイプラインと同じ下限。候補にするかどうかは、画面側のもっと厳しい基準で決める
  function findSignals(t, f, opt) {
    const E = makeEvents(t, f, opt.durations), T = t[t.length - 1] - t[0], out = [];
    let first = null;
    const masked = [];
    for (let it = 0; it < (opt.maxIter || 6) && out.length < 3; it++) {
      prepareEvents(E);
      const r = mesSearch(E, opt.pMin, Math.min(opt.pMax, T / 2));
      if (!r.best.period) break;
      const ev = eventList(E, r.best);
      if (!first) first = { ...r, ev };
      if (r.best.mes < MES_MIN) break;
      const W = r.best.set.W;
      if (!ev.real) { const bad = ev.top; if (!bad) break; masked.push(bad.c); maskEvents(E, [bad.c], W); continue; }
      const dup = out.find((x) => [1, 2, 0.5, 3, 1 / 3].some((k) => Math.abs(r.best.period / (x.best.period * k) - 1) < 0.005));
      if (!dup) out.push({ ...r, ev });
      maskEvents(E, ev.list.map((x) => x.c), W);
    }
    return { signals: out, first, masked: masked.length };
  }

  // まとめて実行
  function analyze(time, flux, quality, opt = {}) {
    let { t, f } = clean(time, flux, quality);
    if (t.length < 200) throw new Error("有効なデータ点が少なすぎます");
    const raw = { t, f };
    ({ t, f } = binTime(t, f, opt.binDays || 10 / 1440));
    const variab = variability(t, f);
    // v2.1: 自転などではっきり明るさが変わる星は、その周期に合わせて窓を狭める（1日の窓では変動が残り、減光が埋もれる）
    let win0 = opt.windowDays || 1.0;
    if (!opt.windowDays && variab.isVar && variab.period < 8) win0 = Math.min(1, Math.max(0.4, variab.period / (opt.vdiv || 5)));
    const durations = (opt.durations || DUR_GRID_H.map((h) => h / 24)).filter((d) => d <= win0 / 2.5);
    const dt = detrend(t, f, win0);
    const c0 = clipUpper(t, dt.flux, 4);
    const found = findSignals(c0.t, c0.f, { pMin: opt.pMin || 0.2, pMax: opt.pMax || 15, durations });
    const strip = (s) => { const { set, ...best } = s.best; return { freqs: s.freqs, power: s.power, best, ev: s.ev }; };
    const list = (found.signals.length ? found.signals : [found.first]).map(strip);
    const cents = opt.centroid;
    const signals = list.map((res) => {
      let c = c0, winUsed = win0;
      if (3 * res.best.duration > win0 && !variab.isVar) {
        winUsed = Math.min(3, 3 * res.best.duration);
        c = clipUpper(t, detrend(t, f, winUsed).flux, 4);
      }
      // ほかの信号の減光は、検証のじゃまになるので外す
      for (const o of list) if (o !== res && found.signals.length) {
        const keep = []; for (let i = 0; i < c.t.length; i++) if (Math.abs(phaseOf(c.t[i], o.best.t0, o.best.period)) * o.best.period > 0.8 * o.best.duration) keep.push(i);
        c = { t: Float64Array.from(keep, (i) => c.t[i]), f: Float64Array.from(keep, (i) => c.f[i]) };
      }
      let best = res.best, v = vet(c.t, c.f, best);
      if (v.snr >= 7 && v.nTransits >= 3) {
        const rb = refineEphemeris(c.t, c.f, best), v2 = vet(c.t, c.f, rb);
        if (v2.snr >= 0.97 * v.snr && v2.nTransits >= v.nTransits) { best = { ...rb }; v = v2; }
        // 注意点のない、変光していない星だけ。箱を広げると変光星の「波型」などの注意点が消えて、偽の候補になる（例：TIC 233660053）
        const tr = !v.flags.length && !variab.isVar ? trapFit(c.t, c.f, best) : null;
        const w = tr && tr.T14 > 1.6 * best.duration && refineDuration(c.t, c.f, res.best, durations.filter((d) => 3 * d <= winUsed), v);
        if (w) { best = w.best; v = w.v; }
      }
      if (v.snr >= 7) {
        v.trap = trapFit(c.t, c.f, best);
        if (v.trap && v.trap.vShape) v.flags.push(`減光がV字（底の平らな部分が全体の${Math.round(v.trap.q * 100)}%）：かすめる食連星の可能性`);
      }
      v.mes = res.best.mes; v.chiRed = res.ev.chiRed; v.real = res.ev.real; v.restMes = res.ev.rest; v.others = res.ev.others;
      v.windowDays = winUsed;
      v.centroid = cents ? centroidTest(time, flux, quality, cents[0], cents[1], best) : null;
      if (v.centroid && v.centroid.maxSig > 3) v.flags.push("減光中に光の重心がずれる：近くの別の星が原因の可能性");
      v.foldFull = foldSummary(c.t, c.f, best, 40, 0.5);
      v.foldZoom = foldSummary(c.t, c.f, best, 30, Math.min(0.5, 2.5 * best.duration / best.period));
      best = { ...best, depth: v.depth };
      return { best, vet: v, freqs: res.freqs, power: res.power, flat: c };
    });
    const s0 = signals[0];
    return { raw, binned: { t, f, trend: dt.trend }, flat: s0.flat, bls: { freqs: s0.freqs, power: s0.power, best: s0.best }, vet: s0.vet, variab, signals };
  }

  const api = { analyze, bls, vet, clean, binTime, detrend, clipUpper, phaseOf, median, mad, shapeTest, variability, guessType, physicalCheck, parityTiming, trapFit, refineEphemeris, refineDuration };
  if (typeof module !== "undefined") module.exports = api;
  else root.BLS = api;
})(typeof self !== "undefined" ? self : this);
