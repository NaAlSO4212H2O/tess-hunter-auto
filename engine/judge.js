// 食連星の判定とGaia DR3の照会（v2.0）
// 画面からもテストからも使えるように、判定の部分は通信なしの関数だけで作る
(function (root) {
  const R_MAX = 25;         // 地球半径。TESSで見える明るさの巨大惑星約700個は、すべて25以下（22を超えるものが8個あるので、22では厳しすぎる）
  const M_STAR = 0.075;     // 太陽質量。これより重い伴星は恒星
  const num = (x) => (x == null || x === "" ? NaN : +x);

  // ---------- Gaia ----------
  // TICの位置（2000年）の近くのGaiaの星を、固有運動で2000年に戻してから比べる
  const gaiaQuery = (ra, dec) => "select g.source_id,g.phot_g_mean_mag,g.ruwe,g.radial_velocity_error,g.rv_nb_transits,g.rv_amplitude_robust," +
    "g.rv_chisq_pvalue,g.rv_renormalised_gof,g.non_single_star,g.ra,g.dec,g.pmra,g.pmdec," +
    "n.nss_solution_type,n.period,n.semi_amplitude_primary,n.eccentricity,n.arg_periastron " +
    "from gaiadr3.gaia_source as g left join gaiadr3.nss_two_body_orbit as n on g.source_id=n.source_id " +
    `where 1=contains(point(g.ra,g.dec),circle(${ra.toFixed(6)},${dec.toFixed(6)},${(25 / 3600).toFixed(6)}))`;

  // txt: Gaia TAP の JSON。source_id は19桁で、そのまま読むと下の桁が丸められるので、先に文字にする
  function parseGaia(txt, ra, dec, tmag) {
    const j = JSON.parse(txt.replace(/([\[,]\s*)(\d{16,20})(?=\s*[,\]])/g, '$1"$2"'));
    if (!Array.isArray(j.metadata) || !Array.isArray(j.data)) throw new Error("Gaiaの応答の形式が違う");
    const col = j.metadata.map((m) => m.name);
    const rows = j.data.map((r) => Object.fromEntries(r.map((v, i) => [col[i], v])));
    const c = Math.cos(dec * Math.PI / 180);
    for (const r of rows) {
      const x = (((r.ra - ra + 540) % 360) - 180) * 3600 * c - 16 * num(r.pmra || 0) / 1000;
      const y = (r.dec - dec) * 3600 - 16 * num(r.pmdec || 0) / 1000;
      r.sep = Math.hypot(x, y);
    }
    const ok = rows.filter((r) => r.sep < 4 && (!(tmag > 0) || Math.abs(r.phot_g_mean_mag - tmag) < 2.5)).sort((a, b) => a.sep - b.sep);
    if (!ok.length) return { found: false };
    const g = ok[0], orbits = ok.filter((r) => r.source_id === g.source_id && r.period != null)
      .map((r) => ({ type: r.nss_solution_type, P: num(r.period), K: num(r.semi_amplitude_primary), e: num(r.eccentricity), w: num(r.arg_periastron) }));
    return { found: true, id: g.source_id, g: num(g.phot_g_mean_mag), ruwe: num(g.ruwe), nss: num(g.non_single_star) || 0, orbits,
      rvAmp: num(g.rv_amplitude_robust), rvN: num(g.rv_nb_transits), rvP: num(g.rv_chisq_pvalue), rvGof: num(g.rv_renormalised_gof) };
  }
  // 視線速度がはっきり変わっているか。前の3条件はGaiaチームが勧める「変動あり」の基準、振れ幅20 km/sは惑星では起こらない大きさ
  const rvBig = (g) => !!(g && g.found && g.rvN >= 10 && g.rvP < 0.01 && g.rvGof > 4 && g.rvAmp > 20);

  // 視線速度の半振幅 K [km/s] から伴星の最小質量 [太陽質量] を求める
  function companionMass(P, K, e, M1) {
    if (!(P > 0 && K > 0)) return NaN;
    const f = 1.0361e-7 * Math.pow(1 - (e > 0 ? e * e : 0), 1.5) * K ** 3 * P;
    let lo = 0, hi = 100;
    for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; m ** 3 / (M1 + m) ** 2 < f ? (lo = m) : (hi = m); }
    return lo;
  }
  const ratioOf = (a, b) => [1, 2, 0.5].find((k) => Math.abs(a / (b * k) - 1) < 0.01);

  // ---------- 位相0.5の浅い減光は、熱い惑星の「二次食」でも起こる ----------
  // 恒星の熱で熱くなった惑星の、いちばん明るい場合（夜側へ熱が逃げない＋光を3割反射）の、恒星に対する表面の明るさ（TESSの波長、約800nm）
  function planetGlow(teff, aOverR) {
    if (!(teff > 2500 && aOverR > 1.5)) return NaN;
    const T = teff * Math.sqrt(1 / aOverR) * Math.pow(2 / 3, 0.25), B = (x) => 1 / (Math.exp(17985 / x) - 1);
    return B(T) / B(teff) + 0.3 / (aOverR * aOverR);
  }
  // 大きさも位相0.5の減光も惑星で説明できるなら true（食連星の注意点から外す）
  function secondaryFitsPlanet(r) {
    const c = r.deep && r.deep.kind !== "var" && r.deep.combined ? r.deep.combined : r.vet;
    const lim = planetGlow(r.teff, r.phys && r.phys.aOverR);
    return r.rp > 0 && r.rp <= R_MAX && c.dSec > 0 && c.depth > 0 && c.dSec / c.depth <= 1.5 * lim;
  }

  // ---------- 周期が2倍の食連星 ----------
  // よく似た2つの星の食連星を半分の周期で折りたたむと、主食と副食が重なって奇偶差も二次食も出ない。
  // そのかわり、食の中間（位相0.5）で、変形した星を横から見るので明るくなる
  function brightMid(r) {
    const one = (v, strict) => {
      if (!v || !(v.depth > 0) || !(v.dSec < -0.02 * v.depth)) return false;
      const red = isFinite(v.snrRed) && v.snrRed > 0 ? v.dSec / (v.depth / v.snrRed) : NaN; // ゆっくりした雑音も考えたσ
      return strict ? (isFinite(red) ? v.secSig < -5 && red < -5 : v.secSig < -10) : v.secSig < -5 && red < -2;
    };
    const c = r.deep && r.deep.kind !== "var" ? r.deep.combined : null;
    if (c) return one(c, true) ? { dSec: c.dSec, sig: c.secSig, P: 2 * c.period, all: true } : null;
    return one(r.vet, false) ? { dSec: r.vet.dSec, sig: r.vet.secSig, P: 2 * r.best.period, all: false } : null;
  }

  // 証拠をまとめる。eb があれば「食連星」、なければ flags だけ（要確認）
  function evidence(r) {
    const flags = [], g = r.gaia, big = r.rp > R_MAX, bm = brightMid(r);
    let eb = null;
    if (big) flags.push(`推定半径が${r.rp.toFixed(0)}地球半径で惑星には大きすぎる（上限の目安${R_MAX}）：食連星の可能性`);
    if (bm) flags.push(`位相0.5で逆に明るい（${Math.round(-bm.dSec * 1e6)} ppm、${Math.abs(bm.sig).toFixed(0)}σ${bm.all ? "、全セクター合計" : ""}）：周期が2倍（${bm.P.toFixed(4)}日）の食連星の可能性`);
    if (g && g.found) {
      const P = r.deep && r.deep.combined ? r.deep.combined.period : r.best.period;
      const o = g.orbits.find((x) => ratioOf(x.P, P));
      if (o) {
        const M1 = r.phys && r.phys.mass > 0.1 && r.phys.mass < 10 ? r.phys.mass : 1;
        const m2 = companionMass(o.P, o.K, o.e, M1), k = ratioOf(o.P, P);
        flags.push(`Gaiaの連星軌道（${o.type}、${o.P.toFixed(4)}日）と周期が一致${k === 1 ? "" : `（${k}倍）`}${isFinite(m2) ? `、伴星は約${m2.toFixed(2)}太陽質量` : ""}`);
        if (!(m2 < M_STAR)) eb = { why: "Gaiaの連星軌道と一致", P: o.P, m2 };
      } else if (g.nss > 0) flags.push("Gaiaで連星として登録（今回の減光と同じ周期の軌道はなし）");
      if (rvBig(g)) {
        if (!o) flags.push(`Gaiaの視線速度が大きく変わる（振れ幅${g.rvAmp.toFixed(0)} km/s、${g.rvN}回）：連星の可能性`);
        if (!eb && (big || bm)) eb = { why: bm ? "周期2倍?・Gaiaの視線速度" : "半径とGaiaの視線速度", P: bm ? bm.P : NaN };
      }
    }
    if (!eb && big && bm) eb = { why: "周期2倍?", P: bm.P };
    return { flags, eb };
  }

  // ---------- 信号がはっきりしているか（v2.1） ----------
  // 新しい探索の結果（vet.mes がある）は MES で判断する。実データの明るさを上下反転した900星（本物の惑星は出ない）では、
  // この基準で注意点もつかない信号は2件だけ。v2.0までの結果は、これまでの基準（SNR 10・SDE 9・3回）のまま
  const TH = { mes: 8, mes2: 12, snrNew: 8, snr: 10, sde: 9, nTransits: 3 };
  function isStrong(best, vet) {
    if (vet.mes == null) return vet.snr >= TH.snr && best.sde >= TH.sde && vet.nTransits >= TH.nTransits;
    return !!vet.real && !(vet.perTransit && vet.perTransit.dominated) && vet.depth < 1 && vet.snr >= TH.snrNew &&
      (vet.nTransits >= 3 ? vet.mes >= TH.mes : vet.nTransits === 2 && vet.mes >= TH.mes2); // 2回だけの減光は、とてもはっきりしたものだけ（注意点が付いて「要確認」になる）
  }
  const isWave = (vet) => !!(vet.shape && (vet.shape.waveLike || vet.shape.ootVar));

  const api = { TH, isStrong, isWave, R_MAX, gaiaQuery, parseGaia, rvBig, companionMass, planetGlow, secondaryFitsPlanet, brightMid, evidence };
  if (typeof module !== "undefined") module.exports = api;
  else root.JUDGE = api;
})(typeof self !== "undefined" ? self : this);
