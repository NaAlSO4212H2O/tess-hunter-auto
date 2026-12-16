/*
 * candidate-filter.js — SOHO Comet Hunter 用の候補ふるい分け
 *
 * 検出済みの候補を受け取り、恒星・宇宙線・偶然の並びを見分けて格付けする。
 * 候補は消さず、verdict を付けて返すだけ（見落とし防止のため）。
 *
 * 使い方:
 *   const r = CometFilter.vet(candidate, frames, { instrument: "C2" });
 *   candidate = { detections: [{ t, x, y, sn }, ...] }   t はミリ秒（Date.getTime()）
 *   frames    = [{ t, width, height, raw, diff }, ...]   raw は1画素1値の配列（輝度）
 *               diff は候補の周りだけの差分画像 { x0, y0, size, data }（または raw と同じ形の配列）
 *               skip: true の画像は「抜けた画像の確認」に使わない（支柱や視野の外を通るとき）
 *               省略可。省略すると S/N だけで判定する
 *   options.scale = 画像の幅 / 1024、options.fit = 検出の並びから「時刻→位置」の関数を作る関数
 *   r.verdict = "promising" | "check" | "low" | "reject"
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CometFilter = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const DEFAULTS = {
    instrument: "C2",
    starDrift: { C2: 12.6, C3: 2.7, CCOR1: 3.6, CCOR2: 3.15 }, // 恒星の動き（画素/時、左→右）
    longTrack: 10,       // これ以上続けて写ったものは、急変や抜けを回数でなく割合で見る
    maxJumpRate: 0.1, maxBlankRate: 0.15,
    minFrames: 5,        // 恒星と宇宙線を除いたあとに必要な枚数
    jumpRatio: 3,        // 隣り合う画像でS/Nがこの倍率を超えて変わったら「急変」
    strongSn: 8,         // この値以上なら「はっきり見える」
    spikeMinSn: 12,      // これより暗い点は形が雑音に埋もれるので、形の判定をしない
    cosmicRatio: 2,      // 宇宙線とみなすのは、ほかの検出のふだんのS/Nのこの倍以上のときだけ
    spikeMinorVar: 0.12, // 像の短いほうの広がり（画素^2）。1画素幅の線や点は 0
    starMinSn: 5,        // 恒星の照合で「像がある」とみなす S/N
    blankSn: 3,          // 予測位置の S/N がこれ未満なら「何もない」
  };
  const HOUR = 3600000;
  const LABEL = { promising: "有望", check: "要確認", low: "低", reject: "除外候補" };

  const median = (a) => {
    if (!a.length) return NaN;
    const s = Array.from(a).sort((p, q) => p - q), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  function pixel(f, img, x, y) {
    if (x < 0 || y < 0 || x >= f.width || y >= f.height) return NaN;
    if (img.data) { // 候補の周りだけの切り抜き
      const px = x - img.x0, py = y - img.y0;
      return px < 0 || py < 0 || px >= img.size || py >= img.size ? NaN : img.data[py * img.size + px];
    }
    return img[y * f.width + x];
  }

  // 周囲の背景と雑音。画像外や NaN の画素は無視する
  function background(get, cx, cy, half) {
    const v = [];
    for (let y = cy - half; y <= cy + half; y++)
      for (let x = cx - half; x <= cx + half; x++) {
        const p = get(x, y);
        if (Number.isFinite(p)) v.push(p);
      }
    if (v.length < 40) return null;
    const med = median(v);
    const sigma = 1.4826 * median(v.map((p) => Math.abs(p - med)));
    return { med, sigma: Math.max(sigma, 0.5) };
  }

  // (x, y) から radius 以内で最も明るい画素
  function findPeak(f, img, x, y, radius) {
    const get = (px, py) => pixel(f, img, px, py);
    const cx = Math.round(x), cy = Math.round(y), r = Math.ceil(radius);
    const bg = background(get, cx, cy, 8);
    if (!bg) return null;
    let best = null;
    for (let py = cy - r; py <= cy + r; py++)
      for (let px = cx - r; px <= cx + r; px++) {
        if (Math.hypot(px - x, py - y) > radius + 0.5) continue;
        const v = get(px, py);
        if (Number.isFinite(v) && (!best || v > best.v)) best = { x: px, y: py, v };
      }
    if (!best) return null;
    return { ...best, amp: best.v - bg.med, sn: (best.v - bg.med) / bg.sigma, med: bg.med };
  }

  // 宇宙線らしい形か。true / false / null（判定できない）
  function isSpike(f, det, o) {
    const img = f.diff || f.raw;
    const p = findPeak(f, img, det.x, det.y, 2);
    if (!p || p.sn < o.spikeMinSn) return null;
    // 細い彗星のにじみは残し、雑音は拾わない高さで切る
    const cut = p.med + Math.max(0.2 * p.amp, (3 * p.amp) / p.sn);
    const seen = new Set(), stack = [[p.x, p.y]], blob = [];
    while (stack.length) {
      const [x, y] = stack.pop(), key = x + "," + y;
      if (seen.has(key) || Math.abs(x - p.x) > 6 || Math.abs(y - p.y) > 6) continue;
      seen.add(key);
      const v = pixel(f, img, x, y);
      if (!(v > cut)) continue;
      blob.push([x, y, v - p.med]);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) if (dx || dy) stack.push([x + dx, y + dy]);
    }
    let w = 0, mx = 0, my = 0, xx = 0, yy = 0, xy = 0;
    for (const [x, y, a] of blob) { w += a; mx += a * x; my += a * y; }
    mx /= w; my /= w;
    for (const [x, y, a] of blob) {
      xx += a * (x - mx) ** 2; yy += a * (y - my) ** 2; xy += a * (x - mx) * (y - my);
    }
    xx /= w; yy /= w; xy /= w;
    const minor = (xx + yy) / 2 - Math.sqrt(((xx - yy) / 2) ** 2 + xy * xy);
    return minor < o.spikeMinorVar;
  }

  // 位置 = a + b*t の最小二乗（t は時間）
  function fitLine(dets) {
    const n = dets.length, t0 = dets.reduce((s, d) => s + d.t, 0) / n;
    const mean = (k) => dets.reduce((s, d) => s + d[k], 0) / n;
    const x0 = mean("x"), y0 = mean("y");
    let tt = 0, tx = 0, ty = 0;
    for (const d of dets) {
      const h = (d.t - t0) / HOUR;
      tt += h * h; tx += h * (d.x - x0); ty += h * (d.y - y0);
    }
    const vx = tt ? tx / tt : 0, vy = tt ? ty / tt : 0;
    return { vx, vy, at: (t) => ({ x: x0 + (vx * (t - t0)) / HOUR, y: y0 + (vy * (t - t0)) / HOUR }) };
  }

  // 前後の画像で、恒星の速さだけ横にずれた位置に像があるか
  function isStar(det, frames, track, drift) {
    return (o) => {
      let tested = 0, hits = 0;
      for (const f of frames) {
        const shift = (drift * (f.t - det.t)) / HOUR;
        if (Math.abs(shift) < 2.5 || Math.abs(shift) > 40) continue;
        const x = det.x + shift, y = det.y, c = track.at(f.t);
        if (Math.hypot(c.x - x, c.y - y) < 4) continue; // 候補自身を拾わない
        const p = findPeak(f, f.raw, x, y, 2);
        if (!p) continue;
        tested++;
        if (p.sn >= o.starMinSn) hits++;
      }
      return hits >= 2 && hits / tested >= 0.6;
    };
  }

  // 検出のなかった画像の予測位置を測る（3×3画素の平均で比べる）
  function forcedSn(f, pos) {
    const img = f.diff || f.raw;
    const box = (x, y) => {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += pixel(f, img, x + dx, y + dy);
      return s / 9;
    };
    const cx = Math.round(pos.x), cy = Math.round(pos.y);
    const bg = background(box, cx, cy, 10);
    if (!bg) return null;
    let best = -Infinity;
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        const v = box(cx + dx, cy + dy);
        if (v > best) best = v;
      }
    return Number.isFinite(best) ? (best - bg.med) / bg.sigma : null;
  }

  const countJumps = (sn, ratio) => {
    let n = 0;
    for (let i = 1; i < sn.length; i++)
      if (Math.max(sn[i], sn[i - 1]) / Math.min(sn[i], sn[i - 1]) > ratio) n++;
    return n;
  };

  function vet(candidate, frames, options) {
    const o = { ...DEFAULTS, ...(options || {}) };
    const scale = o.scale || 1, fit = o.fit || ((d) => fitLine(d).at);
    const drift = o.starDrift[o.instrument] * scale;
    if (!Number.isFinite(drift)) throw new Error("instrument は C2・C3・CCOR1・CCOR2: " + o.instrument);
    const dets = candidate.detections.map((d) => ({ ...d, flag: "ok" })).sort((a, b) => a.t - b.t);
    if (dets.length < 2) throw new Error("detections は2点以上必要");
    frames = (frames || []).slice().sort((a, b) => a.t - b.t);
    const reasons = [], track = { at: fit(dets) };

    // 1. 恒星の混入　2. 宇宙線の形
    for (const d of dets) {
      const f = frames.find((g) => Math.abs(g.t - d.t) < 60000);
      if (!f) continue;
      if (isStar(d, frames, track, drift)(o)) d.flag = "star";
      else if (scale >= 1 && isSpike(f, d, o)) // 512の画像では彗星も1画素ほどに縮むので、形では見分けない
         d.flag = "cosmic";
    }
    // 像の細い本物の彗星は、どの画像でも同じように細い。宇宙線が重なったのなら、その1枚だけ目立って明るいはず
    const usual = median(dets.filter((d) => d.flag === "ok").map((d) => d.sn));
    for (const d of dets) if (d.flag === "cosmic" && d.sn < o.cosmicRatio * usual) d.flag = "ok";
    const stars = dets.filter((d) => d.flag === "star").length;
    const cosmics = dets.filter((d) => d.flag === "cosmic").length;
    const good = dets.filter((d) => d.flag === "ok");
    if (stars) reasons.push(`恒星の混入 ${stars}枚`);
    if (cosmics) reasons.push(`宇宙線らしい鋭い像 ${cosmics}枚`);

    // 3. S/N の急変。1枚だけ宇宙線が重なった本物を落とさないよう、1枚抜いた場合の最小を使う
    const sn = good.map((d) => d.sn);
    const rawJumps = countJumps(sn, o.jumpRatio);
    let jumps = rawJumps;
    if (good.length > o.minFrames)
      for (let i = 0; i < sn.length; i++)
        jumps = Math.min(jumps, countJumps(sn.filter((_, j) => j !== i), o.jumpRatio));
    // 急変が2回以上あり、残りの大半が暗いなら「宇宙線＋雑音」の並びを疑う
    const spikyFaint = rawJumps >= 2 && median(sn) < o.strongSn;
    if (rawJumps) reasons.push(`明るさの急変（${o.jumpRatio}倍超）${rawJumps}回`);

    // 4. 検出のなかった画像の予測位置
    let blanks = 0, probed = 0;
    if (good.length >= 2) {
      const at = fit(good);
      for (const f of frames) {
        if (f.t <= dets[0].t || f.t >= dets[dets.length - 1].t) continue;
        if (dets.some((d) => Math.abs(d.t - f.t) < 60000)) continue;
        const s = f.skip ? null : forcedSn(f, at(f.t));
        if (s === null) continue;
        probed++;
        if (s < o.blankSn) blanks++;
      }
    }
    if (blanks) reasons.push(`予測位置に何もない画像 ${blanks}/${probed}枚`);

    const strong = good.filter((d) => d.sn >= o.strongSn).length;
    // 5. 恒星や宇宙線が2枚以上混ざり、残りも暗い短い並びは、別々のものをつないだ疑いが強い
    const patched = stars + cosmics >= 2 && good.length < o.longTrack && median(sn) < o.strongSn;
    if (patched) reasons.push("恒星・宇宙線を除くと暗い点だけ");
    const long = good.length >= o.longTrack;
    const manyJumps = long ? jumps > o.maxJumpRate * good.length : jumps >= 1 || spikyFaint;
    const manyBlanks = blanks >= 2 && (!long || blanks > o.maxBlankRate * (good.length + blanks));
    let verdict;
    if (good.length < o.minFrames) {
      verdict = "reject";
      reasons.push(`残った検出が${good.length}枚（${o.minFrames}枚必要）`);
    } else if (jumps >= 2 && good.length < o.longTrack) verdict = "reject";
    else if (manyJumps || patched || manyBlanks) verdict = "low";
    else if (strong >= o.minFrames && !blanks) verdict = "promising";
    else {
      verdict = "check";
      if (strong < o.minFrames) reasons.push(`はっきり見える（S/N ${o.strongSn}以上）のは${strong}枚`);
    }
    return {
      verdict, label: LABEL[verdict], reasons, detections: dets,
      counts: { good: good.length, strong, stars, cosmics, jumps: rawJumps, blanks, probed },
      note: `自動判定: ${LABEL[verdict]}${reasons.length ? "（" + reasons.join("、") + "）" : ""}`,
    };
  }

  return { vet, DEFAULTS, LABEL };
});
