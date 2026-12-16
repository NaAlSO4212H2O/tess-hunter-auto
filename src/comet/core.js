// SOHO/LASCO 画像から動く天体（彗星）の候補を探す中心部分
// 画像は 8bit の明るさ（Uint8Array, W×H）。座標は左上が (0,0)。
(function (root) {
  const CometFilter = typeof module !== "undefined" ? require("./candidate-filter.js") : root.CometFilter;
  // カメラごとの既定値（1024×1024 画像の画素単位）
  //  starDrift: 恒星が左→右に動く速さ [px/時]（太陽が星空を1日約1°動くため）
  //  vMin, vMax: 彗星として探す速さの範囲 [px/時]
  //  rIn, rOut: 解析する円環（内側は遮光板、外側は視野外）
  const CAM = {
    c2: { starDrift: 12.6, vMin: 4, vMax: 160, rIn: 200, rOut: 730 },
    c3: { starDrift: 2.7, vMin: 1.5, vMax: 45, rIn: 85, rOut: 730 },
    ccor1: { starDrift: 3.6, vMin: 2, vMax: 64, rIn: 105, rOut: 480 }, // GOES-19。太陽を中心に1024×1024で切り出した画像（2026-12-15の40枚で恒星の動きを実測: 右へ毎時3.6、下へ0.6画素）
    ccor2: { starDrift: 3.15, vMin: 2, vMax: 55, rIn: 105, rOut: 480, blur: 0.6, nBg: 12, k: 3.5, noisy: 1.8, clutter: 1.5 }, // SOLAR-1。元データから作った画像（ccorfits.js）。恒星が真横に動くように回してあり、1画素＝48.5秒角。ぼかし・背景の枚数・しきい値は、報告された彗星候補138点で測って決めた
  };

  // フレーム i の「背景」= 時間が離れた（gap 以上）フレームの中央値。恒星の動きの分だけ横にずらす
  function backgroundSet(times, i, gap, nBg) {
    const cand = [];
    for (let j = 0; j < times.length; j++) if (Math.abs(j - i) >= gap) cand.push(j);
    cand.sort((a, b) => Math.abs(a - i) - Math.abs(b - i));
    return cand.slice(0, nBg);
  }

  // 差分画像（Float32）を作る。scale は画像サイズ / 1024
  // 背景は2通り：(1) ずらさない中央値＝動かない構造（遮光板・支柱・コロナ）を消す
  //              (2) 恒星の動きに合わせてずらした中央値＝恒星を消す
  // 両方の差のうち小さいほうを使うので、どちらでも明るく残る「動く点」だけが残る
  function residual(frames, times, i, W, H, opt) {
    const cam = CAM[opt.camera];
    const set = backgroundSet(times, i, opt.gap || 3, opt.nBg || cam.nBg || 6);
    // v1.2: ずらす量を整数に丸めず、となりの画素との間を補間する。
    // 丸めると恒星が消えきらず、差分に「明暗の対」が残って、恒星を動く点として拾うことがあった
    const shifts = set.map((j) => cam.starDrift * opt.scale * (times[i] - times[j]) / 3600e3);
    const cur = frames[i];
    const va = new Float32Array(set.length), vb = new Float32Array(set.length);
    const bg = set.map((j) => frames[j]);
    const med = (vals, n) => (n % 2 ? vals[(n - 1) >> 1] : 0.5 * (vals[n / 2 - 1] + vals[n / 2]));
    const ins = (vals, n, v) => { let m = n; while (m > 0 && vals[m - 1] > v) { vals[m] = vals[m - 1]; m--; } vals[m] = v; };
    const R = opt.region || { x0: 0, y0: 0, x1: W, y1: H }; // 一部だけ計算するとき
    // v1.5: compact のときは、その一部だけの小さい配列を返す（画像の外は NaN）
    const out = opt.compact ? new Float32Array((R.x1 - R.x0) * (R.y1 - R.y0)).fill(NaN) : new Float32Array(W * H);
    const ox = opt.compact ? R.x0 : 0, oy = opt.compact ? R.y0 : 0, stride = opt.compact ? R.x1 - R.x0 : W;
    for (let y = Math.max(0, R.y0); y < Math.min(H, R.y1); y++) {
      const row = y * W;
      for (let x = Math.max(0, R.x0); x < Math.min(W, R.x1); x++) {
        let na = 0, nb = 0;
        for (let k = 0; k < bg.length; k++) {
          ins(va, na++, bg[k][row + x]);
          const xs = x - shifts[k], x0 = Math.floor(xs), fr = xs - x0;
          if (x0 >= 0 && x0 + 1 < W) ins(vb, nb++, bg[k][row + x0] * (1 - fr) + bg[k][row + x0 + 1] * fr);
        }
        const c = cur[row + x];
        const ra = c - med(va, na);
        const rb = nb >= 3 ? c - med(vb, nb) : ra;
        out[(y - oy) * stride + x - ox] = ra < rb ? ra : rb;
      }
    }
    return out;
  }

  // 32×32 の区画ごとに差分のばらつき（MAD）を求める
  function tileNoise(res, W, H, T) {
    const nx = Math.ceil(W / T), ny = Math.ceil(H / T);
    const sig = new Float32Array(nx * ny), mid = new Float32Array(nx * ny);
    const buf = [];
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      buf.length = 0;
      for (let y = ty * T; y < Math.min(H, ty * T + T); y += 2)
        for (let x = tx * T; x < Math.min(W, tx * T + T); x += 2) buf.push(res[y * W + x]);
      buf.sort((a, b) => a - b);
      const m = buf[buf.length >> 1];
      const dev = buf.map((v) => Math.abs(v - m)).sort((a, b) => a - b);
      sig[ty * nx + tx] = Math.max(1.4826 * dev[dev.length >> 1], 0.3);
      mid[ty * nx + tx] = m;
    }
    return { sig, mid, nx, T };
  }

  // v1.6: 周りの画素と重みをつけて平均する（彗星の像とほぼ同じ広がりの釣鐘形）。
  // 彗星の光は数画素に広がり、雑音は画素ごとにばらばらなので、平均すると彗星のS/Nが上がる。宇宙線の鋭い点は逆に薄まる
  function smooth(src, W, H, sigma) {
    const n = Math.max(1, Math.ceil(2 * sigma)), w = [];
    let sw = 0;
    for (let i = -n; i <= n; i++) { const g = Math.exp(-i * i / (2 * sigma * sigma)); w.push(g); sw += g; }
    for (let i = 0; i < w.length; i++) w[i] /= sw;
    const tmp = new Float32Array(W * H), out = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = n; x < W - n; x++) {
      let t = 0; const k = y * W + x;
      for (let i = -n; i <= n; i++) t += w[i + n] * src[k + i];
      tmp[k] = t;
    }
    for (let y = n; y < H - n; y++) for (let x = 0; x < W; x++) {
      let t = 0; const k = y * W + x;
      for (let i = -n; i <= n; i++) t += w[i + n] * tmp[k + i * W];
      out[k] = t;
    }
    return out;
  }

  // 1フレームの検出：しきい値を超える局所的な明るい点
  function detect(raw, W, H, opt) {
    const cam = CAM[opt.camera], sc = opt.scale;
    const res = smooth(raw, W, H, Math.max(0.6, sc * (cam.blur || 1))); // 広がりは1024の画像で1画素
    const cx = (opt.cx ?? 512) * sc, cy = (opt.cy ?? 512) * sc;
    const rIn = cam.rIn * sc, rOut = (opt.rOut ?? cam.rOut) * sc;
    const nz = tileNoise(res, W, H, Math.max(16, Math.round(32 * sc)));
    const k = cam.k || opt.k || 4.0, R = 2;
    const out = [];
    for (let y = R; y < H - R; y++) {
      const dy = y - cy;
      for (let x = R; x < W - R; x++) {
        const v = res[y * W + x];
        if (v <= 0) continue;
        const ti = Math.floor(y / nz.T) * nz.nx + Math.floor(x / nz.T), s = nz.sig[ti], m0 = nz.mid[ti]; // 区画のふだんの値も引く
        if (v - m0 < k * s) continue;
        const dx = x - cx, r2 = dx * dx + dy * dy;
        if (r2 < rIn * rIn || r2 > rOut * rOut) continue;
        if (opt.mask && opt.mask[y * W + x]) continue; // v1.3: 遮光板・支柱の周り
        let isMax = true;
        for (let yy = -R; yy <= R && isMax; yy++)
          for (let xx = -R; xx <= R; xx++) {
            if (!xx && !yy) continue;
            if (res[(y + yy) * W + x + xx] > v) { isMax = false; break; }
          }
        if (!isMax) continue;
        // 重心で位置を細かく
        let sw = 0, sx = 0, sy = 0;
        for (let yy = -1; yy <= 1; yy++) for (let xx = -1; xx <= 1; xx++) {
          const w = Math.max(0, res[(y + yy) * W + x + xx]);
          sw += w; sx += w * (x + xx); sy += w * (y + yy);
        }
        out.push({ x: sx / sw, y: sy / sw, peak: raw[y * W + x], snr: (v - m0) / s });
      }
    }
    out.sort((a, b) => b.snr - a.snr);
    return out.slice(0, opt.maxDet || 800);
  }

  // 検出をフレーム間でつないで「まっすぐ一定の速さ」の並びを探す
  function link(dets, times, opt) {
    const cam = CAM[opt.camera], sc = opt.scale;
    const vMax = (opt.vMax ?? cam.vMax) * sc, vMin = (opt.vMin ?? cam.vMin) * sc;
    const minPts = opt.minPts || 6, maxGap = opt.maxGap || 2;
    const n = times.length;
    // 空間インデックス
    const G = 16;
    const grids = dets.map((list) => {
      const g = new Map();
      list.forEach((d, idx) => {
        const key = ((d.x / G) | 0) + "," + ((d.y / G) | 0);
        if (!g.has(key)) g.set(key, []);
        g.get(key).push(idx);
      });
      return g;
    });
    const near = (f, x, y, rad) => {
      const res = [];
      const g = grids[f];
      for (let gy = Math.floor((y - rad) / G); gy <= Math.floor((y + rad) / G); gy++)
        for (let gx = Math.floor((x - rad) / G); gx <= Math.floor((x + rad) / G); gx++) {
          const l = g.get(gx + "," + gy);
          if (l) for (const idx of l) {
            const d = dets[f][idx];
            const dd = Math.hypot(d.x - x, d.y - y);
            if (dd <= rad) res.push({ idx, d, dd });
          }
        }
      return res;
    };
    const tracks = [];
    const used = new Set();
    for (let f0 = 0; f0 < n - minPts + 1; f0++) {
      for (let a = 0; a < dets[f0].length; a++) {
        const A = dets[f0][a];
        for (let f1 = f0 + 1; f1 <= Math.min(n - 1, f0 + maxGap); f1++) {
          const dtH = (times[f1] - times[f0]) / 3600e3;
          for (const nb of near(f1, A.x, A.y, vMax * dtH)) {
            const B = nb.d;
            const vx = (B.x - A.x) / dtH, vy = (B.y - A.y) / dtH;
            const sp = Math.hypot(vx, vy);
            if (sp < vMin || sp > vMax) continue;
            // 予測して伸ばす
            const pts = [{ f: f0, i: a, ...A }, { f: f1, i: nb.idx, ...B }];
            let last = f1, miss = 0;
            let pred = { t0: times[f0], x0: A.x, y0: A.y, vx, vy };
            for (let f = f1 + 1; f < n && miss <= maxGap; f++) {
              const dt = (times[f] - times[f0]) / 3600e3;
              const { x: X, y: Y } = posAt(pred, times[f]);
              // v1.7: 5点以上つながれば予測が正確になるので、探す範囲を広げすぎない（広いと末尾で雑音を拾う）
              const since = (times[f] - times[last]) / 3600e3;
              const tol = (opt.tol || 2.5) * Math.max(1, sc * 1.5) + (pts.length >= 5 ? 0.06 * sp * since : 0.05 * sp * dt);
              const hits = near(f, X, Y, tol);
              if (hits.length) {
                hits.sort((u, v) => u.dd - v.dd);
                pts.push({ f, i: hits[0].idx, ...hits[0].d });
                last = f; miss = 0;
                // 速度を最小二乗で更新
                pred = fitTrack(pts, times, opt);
              } else miss++;
            }
            if (pts.length < minPts) continue;
            const fit = trimTrack(pts, times, opt, minPts, (opt.maxRms || 1.8) * Math.max(1, sc));
            if (pts.length < minPts || fit.rms > (opt.maxRms || 1.8) * Math.max(1, sc)) continue;
            const fsp = Math.hypot(fit.vx, fit.vy);
            if (fsp < vMin || fsp > vMax) continue;
            const key = pts.map((p) => p.f + ":" + p.i).join("|");
            if (used.has(key)) continue;
            used.add(key);
            tracks.push({ pts, fit });
          }
        }
      }
    }
    return mergeTracks(dedupe(tracks), times, opt);
  }

  // v1.7: 外れた点を除いて当てはめ直す（除くのは全体の1/4まで）。
  // v1.6までは、本物の並びの末尾に雑音が1点混ざっただけで、ずれが基準を超え、並び全体を捨てていた
  function trimTrack(pts, times, opt, minPts, maxRms) {
    let fit = fitTrack(pts, times, opt), left = Math.floor(pts.length / 4);
    while (fit.rms > maxRms && left-- > 0 && pts.length > minPts) {
      let best = null;
      for (let i = 0; i < pts.length; i++) {
        const q = pts.filter((_, j) => j !== i), ft = fitTrack(q, times, opt);
        if (!best || ft.rms < best.ft.rms) best = { i, ft };
      }
      pts.splice(best.i, 1); fit = best.ft;
    }
    return fit;
  }

  // 同じ天体が途中で切れて2本になったものを1本にまとめる
  function mergeTracks(tracks, times, opt) {
    const sc = opt.scale;
    tracks.sort((a, b) => a.pts[0].f - b.pts[0].f);
    let changed = true;
    while (changed) {
      changed = false;
      outer: for (let i = 0; i < tracks.length; i++) for (let j = 0; j < tracks.length; j++) {
        if (i === j) continue;
        const A = tracks[i], B = tracks[j];
        const aEnd = A.pts[A.pts.length - 1].f, bStart = B.pts[0].f;
        if (bStart <= aEnd) continue;
        const dv = Math.hypot(A.fit.vx - B.fit.vx, A.fit.vy - B.fit.vy);
        const sp = Math.hypot(A.fit.vx, A.fit.vy);
        if (dv > 0.25 * sp + 1.5 * sc) continue;
        const t = (times[bStart] - A.fit.t0) / 3600e3;
        const { x: X, y: Y } = posAt(A.fit, times[bStart]);
        if (Math.hypot(B.pts[0].x - X, B.pts[0].y - Y) > 4 * Math.max(1, sc) + 0.1 * sp * (t - (times[aEnd] - A.fit.t0) / 3600e3)) continue;
        const pts = A.pts.concat(B.pts);
        const fit = fitTrack(pts, times, opt);
        if (fit.rms > (opt.maxRms || 1.8) * Math.max(1, sc) * 1.2) continue;
        tracks[i] = { pts, fit };
        tracks.splice(j, 1);
        changed = true;
        break outer;
      }
    }
    return tracks;
  }

  function fitLine(pts, times) {
    const t0 = times[pts[0].f];
    let st = 0, sx = 0, sy = 0, stt = 0, stx = 0, sty = 0;
    const n = pts.length;
    for (const p of pts) {
      const t = (times[p.f] - t0) / 3600e3;
      st += t; sx += p.x; sy += p.y; stt += t * t; stx += t * p.x; sty += t * p.y;
    }
    const den = n * stt - st * st || 1e-9;
    const vx = (n * stx - st * sx) / den, vy = (n * sty - st * sy) / den;
    const x0 = (sx - vx * st) / n, y0 = (sy - vy * st) / n;
    let ss = 0;
    for (const p of pts) {
      const t = (times[p.f] - t0) / 3600e3;
      ss += (p.x - (x0 + vx * t)) ** 2 + (p.y - (y0 + vy * t)) ** 2;
    }
    return { vx, vy, x0, y0, t0, rms: Math.sqrt(ss / n) };
  }

  // v1.4: 太陽へ落ちていく彗星は加速する。C2では直線・一定の速さからのずれがすぐ大きくなり、途中で切れたり捨てられたりしていた。
  // 直線より明らかに合い、しかも加速が「太陽向き」で「太陽の重力で説明できる大きさ」のときだけ、加速つきの当てはめを使う
  const SUN_GM = 5.04;                    // 太陽の重力 GM［太陽半径^3/時^2］
  const RSUN = { c2: 80.7, c3: 17.1, ccor1: 24.5, ccor2: 20 };    // 太陽半径1つ分の画素数（1024画像）
  function posAt(fit, time) {
    const t = (time - fit.t0) / 3600e3, q = fit.quad;
    return q ? { x: q.x0 + q.vx * t + 0.5 * q.ax * t * t, y: q.y0 + q.vy * t + 0.5 * q.ay * t * t } : { x: fit.x0 + fit.vx * t, y: fit.y0 + fit.vy * t };
  }
  function fitTrack(pts, times, opt) {
    const lin = fitLine(pts, times), n = pts.length;
    if (n < 6) return lin;
    const sc = opt.scale, T = pts.map((p) => (times[p.f] - lin.t0) / 3600e3), tm = T.reduce((a, b) => a + b, 0) / n;
    // u = t - 平均。u^2 から1次までの成分を除いた g に、直線からの残りを当てはめる
    let s2 = 0, s3 = 0; for (const t of T) { const u = t - tm; s2 += u * u; s3 += u * u * u; }
    if (!(s2 > 0)) return lin;
    const g = T.map((t) => { const u = t - tm; return u * u - s2 / n - (s3 / s2) * u; });
    let gg = 0, gx = 0, gy = 0;
    pts.forEach((p, i) => { gg += g[i] * g[i]; gx += g[i] * (p.x - lin.x0 - lin.vx * T[i]); gy += g[i] * (p.y - lin.y0 - lin.vy * T[i]); });
    if (!(gg > 1e-12)) return lin;
    const bx = gx / gg, by = gy / gg, ax = 2 * bx, ay = 2 * by;
    const gain = (gx * gx + gy * gy) / gg, ss = lin.rms * lin.rms * n, rms = Math.sqrt(Math.max(ss - gain, 0) / n);
    if (gain < 12 * Math.max(ss - gain, 0.02 * n) / Math.max(1, 2 * n - 6)) return lin; // はっきり良くならなければ直線のまま
    const cx = (opt.cx ?? 512) * sc, cy = (opt.cy ?? 512) * sc, m = pts[n >> 1];
    const rx = cx - m.x, ry = cy - m.y, r = Math.hypot(rx, ry) || 1, a = Math.hypot(ax, ay);
    const rMin = Math.min(...pts.map((p) => Math.hypot(p.x - cx, p.y - cy))), px = RSUN[opt.camera] * sc;
    const aMax = SUN_GM / Math.max(rMin / px, 1) ** 2 * px;
    if ((ax * rx + ay * ry) / r < 0.7 * a || a > 1.5 * aMax) return lin;
    // u の式を t の式に直す
    const c0x = -bx * (s2 / n) + bx * (s3 / s2) * tm + bx * tm * tm, c0y = -by * (s2 / n) + by * (s3 / s2) * tm + by * tm * tm;
    const c1x = -bx * (s3 / s2) - 2 * bx * tm, c1y = -by * (s3 / s2) - 2 * by * tm;
    return { ...lin, rms, quad: { x0: lin.x0 + c0x, y0: lin.y0 + c0y, vx: lin.vx + c1x, vy: lin.vy + c1y, ax, ay } };
  }

  function dedupe(tracks) {
    tracks.sort((a, b) => b.pts.length - a.pts.length || score(b) - score(a));
    const taken = new Set(), out = [];
    for (const t of tracks) {
      const ids = t.pts.map((p) => p.f + ":" + p.i);
      const overlap = ids.filter((k) => taken.has(k)).length;
      if (overlap >= 2) continue;
      ids.forEach((k) => taken.add(k));
      out.push(t);
    }
    return out;
  }
  function score(t) { return t.pts.reduce((s, p) => s + p.snr, 0); }

  // 候補の特徴づけと選別
  function characterize(track, opt) {
    const cam = CAM[opt.camera], sc = opt.scale;
    const { vx, vy } = track.fit;
    const sp = Math.hypot(vx, vy) / sc; // 1024 換算 px/時
    const cx = (opt.cx ?? 512) * sc, cy = (opt.cy ?? 512) * sc;
    const p = track.pts[Math.floor(track.pts.length / 2)];
    const rx = p.x - cx, ry = p.y - cy, r = Math.hypot(rx, ry) || 1;
    const vr = (rx * vx + ry * vy) / r / sc; // 太陽から離れる向きが正
    const flags = [];
    const starLike = Math.abs(vy / sc) < 0.35 * cam.starDrift + 0.5 && vx > 0 && Math.abs(vx / sc - cam.starDrift) < 0.6 * cam.starDrift + 0.5;
    if (starLike) flags.push("恒星と同じ動き");
    const meanPeak = track.pts.reduce((s, q) => s + q.peak, 0) / track.pts.length;
    const horizontal = Math.abs(vy) < 0.15 * Math.abs(vx);
    if (horizontal && meanPeak > 60) flags.push("明るく水平に動く：惑星の可能性");
    else if (horizontal) flags.push("ほぼ水平に動く：恒星や惑星の可能性");
    // v1.7: 太陽に近い彗星はC2では毎時20画素以上で動く。数画素しか動かないものは、動かない構造のゆらぎ
    if (opt.camera === "c2" && sp < 8) flags.push("C2の彗星にしては遅すぎる：コロナや画像の縁のゆらぎの可能性");
    const snr = track.pts.reduce((s, q) => s + q.snr, 0) / track.pts.length;
    if (!starLike && Math.abs(sp - cam.starDrift) < 0.35 * cam.starDrift + 0.3) flags.push("恒星に近い速さ");
    return {
      speed: sp, vx: vx / sc, vy: vy / sc, vr, towardSun: vr < 0,
      meanSnr: snr, meanPeak, nPts: track.pts.length, rms: track.fit.rms / sc,
      starLike, flags, outward: vr > 0.95 * sp && sp > 2 * cam.vMin, accel: !!track.fit.quad,
      score: track.pts.length * snr * (vr < 0 ? 1.5 : 1) * (horizontal ? 0.3 : 1),
    };
  }

  // v1.3: 支柱（パイロン）の自動マスク。
  // 数枚の画像の中央値をとり、太陽から同じ距離（円環）の明るさの中央値の半分より暗く、細長く伸びたものを支柱とし、
  // その周りを少し広げて検出の対象から外す（縁では差分のむらが大きく、偽の点が出やすいため）
  function darkMask(frames, W, H, opt) {
    const sc = opt.scale, cx = (opt.cx ?? 512) * sc, cy = (opt.cy ?? 512) * sc;
    const pick = [];
    const step = Math.max(1, Math.floor(frames.length / 7));
    for (let i = 0; i < frames.length && pick.length < 7; i += step) pick.push(frames[i]);
    const med = new Float32Array(W * H), v = new Float32Array(pick.length);
    for (let k = 0; k < W * H; k++) { for (let j = 0; j < pick.length; j++) v[j] = pick[j][k]; for (let a = 1; a < v.length; a++) { const q = v[a]; let b = a; while (b > 0 && v[b - 1] > q) { v[b] = v[b - 1]; b--; } v[b] = q; } med[k] = v[v.length >> 1]; }
    const nR = Math.ceil(Math.hypot(W, H) / 2) + 2, bins = Array.from({ length: nR }, () => []);
    for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) bins[Math.round(Math.hypot(x - cx, y - cy))].push(med[y * W + x]);
    const rad = bins.map((b) => { if (!b.length) return 0; b.sort((a, c) => a - c); return b[b.length >> 1]; });
    // 5×5 でぼかしてから、同じ距離の明るさの半分より暗い画素を拾う（JPEG のざらつきで支柱が点々に切れないように）
    const B = Math.max(1, Math.round(2 * sc)), sm = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let t = 0, c = 0;
      for (let yy = Math.max(0, y - B); yy <= Math.min(H - 1, y + B); yy++) for (let xx = Math.max(0, x - B); xx <= Math.min(W - 1, x + B); xx++) { t += med[yy * W + xx]; c++; }
      sm[y * W + x] = t / c;
    }
    const dark = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const r = Math.round(Math.hypot(x - cx, y - cy));
      if (r < CAM[opt.camera].rIn * sc || r > CAM[opt.camera].rOut * sc) continue; // 視野の中だけ（外の真っ暗な部分とつながらないように）
      if (rad[r] > 8 && sm[y * W + x] < 0.5 * rad[r]) dark[y * W + x] = 1;
    }
    // 支柱は太陽から外へ長く伸びる細い帯。暗い画素のかたまりごとに、太陽からの距離方向の長さと平均の幅を調べ、
    // 「長さ120画素以上・平均の幅30画素未満」（1024画像）のものだけを残す。
    // コロナの暗い部分（太く短い。クロイツ群の彗星が来る南東のことも）や、データの欠けた四角い部分はマスクしない
    const lab = new Int32Array(W * H), keep = new Uint8Array(W * H), stack = [];
    let nl = 0;
    for (let k0 = 0; k0 < W * H; k0++) {
      if (!dark[k0] || lab[k0]) continue;
      nl++; lab[k0] = nl; stack.push(k0);
      const members = []; let rmin = 1e9, rmax = 0;
      while (stack.length) {
        const k = stack.pop(); members.push(k);
        const x = k % W, y = (k / W) | 0, r = Math.hypot(x - cx, y - cy);
        if (r < rmin) rmin = r; if (r > rmax) rmax = r;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const kk = yy * W + xx;
          if (dark[kk] && !lab[kk]) { lab[kk] = nl; stack.push(kk); }
        }
      }
      const len = rmax - rmin, width = members.length / Math.max(1, len);
      if (len >= 120 * sc && width < 30 * sc) for (const k of members) keep[k] = 1;
    }
    for (let k = 0; k < W * H; k++) dark[k] = keep[k];
    // 広げる（1024画像で4画素）
    const g = Math.max(1, Math.round(4 * sc)), mask = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (!dark[y * W + x]) continue;
      for (let yy = Math.max(0, y - g); yy <= Math.min(H - 1, y + g); yy++) for (let xx = Math.max(0, x - g); xx <= Math.min(W - 1, x + g); xx++) mask[yy * W + xx] = 1;
    }
    return mask;
  }

  // 明るさが時間とともに大きくゆれる場所（CCOR-2の支柱のまわりの縞、視野の縁）を 8×8 画素の区画ごとに調べ、mask に足す。
  // ここから出る強い偽物が候補の枠を埋めて、本物を押し出すため。ゆれが全体の中央値の limit 倍を超える区画を外す
  function noisyMask(frames, W, H, opt, mask, limit) {
    const cam = CAM[opt.camera], sc = opt.scale, cx = (opt.cx ?? 512) * sc, cy = (opt.cy ?? 512) * sc, T = 8, nx = Math.ceil(W / T), ny = Math.ceil(H / T);
    const lev = new Float32Array(nx * ny).fill(NaN), d = [], all = [];
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      const x0 = tx * T, y0 = ty * T, r = Math.hypot(x0 + T / 2 - cx, y0 + T / 2 - cy);
      if (r < cam.rIn * sc || r > cam.rOut * sc) continue;
      d.length = 0;
      for (let i = 2; i < frames.length; i += 2) for (let y = y0; y < Math.min(H, y0 + T); y += 2) for (let x = x0; x < Math.min(W, x0 + T); x += 2) {
        const a = frames[i][y * W + x], b = frames[i - 2][y * W + x];
        d.push(!a !== !b ? 255 : a === 255 || a === 1 ? 64 : Math.abs(a - b)); // 欠けたり、振り切れたりする画素も騒がしいとみなす
      }
      if (!d.length) continue;
      d.sort((a, b) => a - b); all.push(lev[ty * nx + tx] = d[Math.floor(d.length * 0.6)]);
    }
    const med = all.sort((a, b) => a - b)[all.length >> 1];
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      if (!(lev[ty * nx + tx] > limit * med)) continue;
      for (let y = Math.max(0, ty * T - 4); y < Math.min(H, ty * T + T + 4); y++) for (let x = Math.max(0, tx * T - 4); x < Math.min(W, tx * T + T + 4); x++) mask[y * W + x] = 1;
    }
    return mask;
  }

  // v1.2: 恒星かどうかを、元画像で長い時間をかけて確かめる。
  // 候補の真ん中の位置から「恒星と同じ動き」をした場合の位置を、候補の期間から1.5時間以上離れた画像で調べ、
  // そこにも点があれば恒星（短い時間の検出だけでは、恒星の速さを読み違えることがある）
  function starCheck(frames, times, W, H, track, opt) {
    const cam = CAM[opt.camera], sc = opt.scale;
    const mid = track.pts[Math.floor(track.pts.length / 2)], tm = times[mid.f];
    const t0 = times[track.pts[0].f], t1 = times[track.pts[track.pts.length - 1].f];
    let n = 0, hit = 0;
    const B = 7, tol = 1.6 * Math.max(1, sc);
    for (let i = 0; i < frames.length; i++) {
      const away = Math.min(Math.abs(times[i] - t0), Math.abs(times[i] - t1)) / 3600e3;
      if (times[i] >= t0 && times[i] <= t1) continue;
      if (away < 1.5) continue;
      const px = mid.x + cam.starDrift * sc * (times[i] - tm) / 3600e3, py = mid.y;
      const xi = Math.round(px), yi = Math.round(py);
      if (xi < B + 2 || yi < B + 2 || xi >= W - B - 2 || yi >= H - B - 2) continue;
      const f = frames[i], box = [];
      for (let y = yi - B; y <= yi + B; y++) for (let x = xi - B; x <= xi + B; x++) box.push(f[y * W + x]);
      box.sort((a, b) => a - b);
      const med = box[box.length >> 1];
      const dev = box.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
      const sig = Math.max(1.4826 * dev[dev.length >> 1], 1);
      // 予測位置のまわり（±2画素）でいちばん明るい画素と、その重心
      let bx = xi, by = yi, bv = -1e9;
      for (let y = yi - 2; y <= yi + 2; y++) for (let x = xi - 2; x <= xi + 2; x++) if (f[y * W + x] > bv) { bv = f[y * W + x]; bx = x; by = y; }
      n++;
      if ((bv - med) / sig < 4) continue;
      let sw = 0, sx = 0, sy = 0;
      for (let y = by - 1; y <= by + 1; y++) for (let x = bx - 1; x <= bx + 1; x++) { const w = Math.max(0, f[y * W + x] - med); sw += w; sx += w * x; sy += w * y; }
      if (sw > 0 && Math.hypot(sx / sw - px, sy / sw - py) <= tol) hit++;
    }
    return { n, hit, star: n >= 4 && hit >= 0.7 * n };
  }

  // 検出が集中する場所（遮光板の縁・支柱の縁・明るい星の周りなど）の地図
  function densityMap(dets, W, H, cell) {
    const nx = Math.ceil(W / cell), ny = Math.ceil(H / cell);
    const m = new Float32Array(nx * ny);
    for (const list of dets) for (const d of list) m[Math.floor(d.y / cell) * nx + Math.floor(d.x / cell)]++;
    for (let i = 0; i < m.length; i++) m[i] /= Math.max(1, dets.length);
    return { m, nx, cell, at: (x, y) => m[Math.min(ny - 1, Math.floor(y / cell)) * nx + Math.min(nx - 1, Math.floor(x / cell))] };
  }

  // v1.5: 候補を1つずつ測り直して格付けする（恒星の混入・宇宙線の形・明るさの急変・抜けた画像）。
  // 差分画像を全部残すとメモリを何百MBも使うので、候補の周り（±20画素）だけ計算し直す
  function vetTrack(frames, times, W, H, track, opt) {
    const cam = CAM[opt.camera], sc = opt.scale, B = 20;
    const cx = (opt.cx ?? 512) * sc, cy = (opt.cy ?? 512) * sc;
    const f0 = track.pts[0].f, f1 = track.pts[track.pts.length - 1].f, byF = new Map(track.pts.map((p) => [p.f, p]));
    const list = frames.map((raw, i) => {
      const fr = { t: times[i], width: W, height: H, raw };
      if (i < f0 || i > f1) return fr; // 恒星の照合にだけ使う
      const p = byF.get(i) || posAt(track.fit, times[i]);
      const x0 = Math.round(p.x) - B, y0 = Math.round(p.y) - B, size = 2 * B + 1;
      fr.diff = { x0, y0, size, data: residual(frames, times, i, W, H, { ...opt, compact: true, region: { x0, y0, x1: x0 + size, y1: y0 + size } }) };
      const r = Math.hypot(p.x - cx, p.y - cy), xi = Math.round(p.x), yi = Math.round(p.y);
      const out = xi < 0 || yi < 0 || xi >= W || yi >= H;
      // 遮光板・支柱・視野の外や、データの欠けた部分では「何もない」のが当たり前なので数えない
      fr.skip = out || r < cam.rIn * sc + 4 || r > cam.rOut * sc - 4 || !!(opt.mask && opt.mask[yi * W + xi]) || raw[yi * W + xi] < 3;
      return fr;
    });
    const r = CometFilter.vet({ detections: track.pts.map((p) => ({ t: times[p.f], f: p.f, x: p.x, y: p.y, sn: p.snr })) }, list, {
      instrument: opt.camera.toUpperCase(), scale: sc,
      fit: (d) => { const ft = fitTrack(d, times, opt); return (t) => posAt(ft, t); },
    });
    // v1.7: 動きに合わせて重ねた像のぼやけ具合。中心（半径1.5画素）に対する、まわり（4〜6画素）の明るさの比
    const sum = [[0, 0], [0, 0], [0, 0]];
    for (const p of track.pts) {
      const d = list[p.f].diff;
      for (let y = 0; y < d.size; y++) for (let x = 0; x < d.size; x++) {
        const v = d.data[y * d.size + x], q = Math.hypot(d.x0 + x - p.x, d.y0 + y - p.y) / Math.max(1, sc);
        const z = q <= 1.5 ? 0 : q >= 4 && q <= 6 ? 1 : q >= 13 && q <= 18 ? 2 : -1;
        if (z >= 0 && Number.isFinite(v)) { sum[z][0] += v; sum[z][1]++; }
      }
    }
    const av = sum.map(([a, n]) => (n ? a / n : 0)), blur = (av[1] - av[2]) / Math.max(av[0] - av[2], 0.5);
    return { verdict: r.verdict, label: r.label, blur, reasons: r.reasons, marks: r.detections.map((d) => d.flag) };
  }

  // まとめて実行
  function analyze(frames, times, W, H, opt) {
    const dets = [];
    if (opt.useMask !== false) opt = { ...opt, mask: darkMask(frames, W, H, opt) };
    if (opt.mask && CAM[opt.camera].noisy) noisyMask(frames, W, H, opt, opt.mask, CAM[opt.camera].noisy);
    for (let i = 0; i < frames.length; i++) {
      if (opt.progress) opt.progress(i, frames.length);
      const res = residual(frames, times, i, W, H, opt);
      dets.push(detect(res, W, H, opt));
    }
    const dm = densityMap(dets, W, H, Math.round(24 * opt.scale));
    const all = link(dets, times, opt)
      .map((t) => {
        const info = characterize(t, opt);
        // 通り道の検出の混み具合（1フレームあたり、1区画あたり）。自分自身の1点分を引く
        const own = new Map();
        const cellOf = (p) => Math.floor(p.y / dm.cell) * dm.nx + Math.floor(p.x / dm.cell);
        t.pts.forEach((p) => own.set(cellOf(p), (own.get(cellOf(p)) || 0) + 1));
        const dens = t.pts.map((p) => Math.max(0, dm.at(p.x, p.y) - own.get(cellOf(p)) / frames.length));
        dens.sort((a, b) => a - b);
        info.clutter = dens[dens.length >> 1];
        if (info.clutter > (opt.maxClutter ?? CAM[opt.camera].clutter ?? 0.4)) { info.flags.push("雑音の多い場所（遮光板や支柱の縁など）"); info.score *= 0.2; }
        // v1.2: 画像の空白をまたいだ並び・検出の抜けが多い並びは、偶然の並びのことが多い
        const fs = t.pts.map((p) => p.f);
        const span = fs[fs.length - 1] - fs[0] + 1;
        info.coverage = t.pts.length / span;
        // 30分を超える空白で区切った区間ごとの検出数。いちばん長い区間に5点以上なければ、
        // 空白の前後の短い並びを無理につないだもの（本物なら空白の前か後で5枚以上続けて写るはず）
        let gapMin = 0, run = 1, bestRun = 1;
        for (let q = 1; q < t.pts.length; q++) {
          const g = (times[t.pts[q].f] - times[t.pts[q - 1].f]) / 60e3;
          gapMin = Math.max(gapMin, g);
          run = g > 30 ? 1 : run + 1; bestRun = Math.max(bestRun, run);
        }
        info.maxGapMin = gapMin; info.bestRun = bestRun;
        if (gapMin > 30 && bestRun < 5) { info.flags.push(`画像の空白（${Math.round(gapMin)}分）の前後の短い並びをつないでいる（続けて写ったのは最大${bestRun}枚）：偶然の並びの可能性`); info.score *= 0.3; }
        const sc2 = starCheck(frames, times, W, H, t, opt);
        info.starCheck = sc2;
        if (sc2.star) { info.flags.push(`長い時間で測り直すと恒星と同じ動き（候補の前後${sc2.n}枚中${sc2.hit}枚で、恒星の動きの先に同じ点）`); info.starLike = true; }
        if (info.coverage < 0.75) { info.flags.push(`検出の抜けが多い（期間中の画像の${Math.round(info.coverage * 100)}%でしか写っていない）`); info.score *= 0.5; }
        return { ...t, info };
      });
    const ranked = all.filter((t) => !t.info.starLike)
      // 短くて弱いものは偶然の並びの可能性が高いので落とす
      // v1.7: 暗くても、抜けがほとんどなく、きれいに直線に並ぶものは残す
      .filter((t) => !(t.info.nPts <= 8 && t.info.meanSnr < (t.info.coverage > 0.85 && t.info.rms < 1 ? 4.7 : opt.minShortSnr ?? 6)))
      .sort((a, b) => b.info.score - a.info.score)
      .slice(0, 2 * (opt.maxTracks || 30));
    // v1.5: 上位だけ測り直し、「低」「除外候補」には注意点を付けて下げる（消しはしない）
    for (const t of ranked) {
      const v = t.info.vet = vetTrack(frames, times, W, H, t, opt);
      // 太陽からまっすぐ外へ流れる、ぼやけた塊は、コロナのガス（太陽風の塊やCME）。点状なら、太陽を回ってきた彗星かもしれないので付けない
      if (t.info.outward && v.blur > 0.1) t.info.flags.push("ぼやけた塊が太陽からまっすぐ外へ動く：コロナから流れ出すガスの可能性");
      // ほかの注意点（遮光板の縁など）がある候補に「有望」とは出さない
      if (v.verdict === "promising" && t.info.flags.length) { v.verdict = "check"; v.label = CometFilter.LABEL.check; v.reasons.push("ほかの注意点あり"); }
      if (v.verdict === "low" || v.verdict === "reject") {
        t.info.flags.push(`自動判定「${v.label}」：${v.reasons.join("、")}`);
        t.info.score *= v.verdict === "low" ? 0.3 : 0.1;
      }
    }
    const tracks = ranked.sort((a, b) => b.info.score - a.info.score).slice(0, opt.maxTracks || 30);
    // v1.4: 恒星とわかった並びも返す（以前の解析で候補にしたものを、あとから「恒星」と訂正するため）
    return { tracks, stars: all.filter((t) => t.info.starLike), nDet: dets.map((d) => d.length) };
  }

  const api = { CAM, residual, detect, link, fitLine, fitTrack, posAt, characterize, analyze, backgroundSet, densityMap, starCheck, darkMask, noisyMask, vetTrack, smooth };
  if (typeof module !== "undefined") module.exports = api;
  else root.CometCore = api;
})(typeof self !== "undefined" ? self : this);
