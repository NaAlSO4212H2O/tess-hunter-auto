// K2（ケプラー衛星の後半の観測、2014〜2018年）の探索。TESSで調べるものがなくなったときに、残り時間で進める
const C = require("./core.js");
const S3 = "https://stpubdata.s3.us-east-1.amazonaws.com/", EV = "https://archive.stsci.edu/hlsps/everest/v2/";
// EVERESTがある観測期間（キャンペーン）だけ。9は重力レンズ用、19は観測が短くEVERESTがない。10は前半が使えないので後半の102、11は111と112に分かれている
const CAMPAIGNS = ["05", "06", "07", "08", "12", "13", "14", "15", "16", "17", "18", "01", "02", "03", "04", "102", "111", "112", "00"];
const name = (c) => "K2C" + (c.length === 3 ? c : +c);
const s3dir = (c) => `k2/public/lightcurves/c${c.length === 3 ? c : +c}/`;
async function page(c, after, n) {
  const u = new URL(S3); u.searchParams.set("list-type", "2"); u.searchParams.set("prefix", s3dir(c)); u.searchParams.set("max-keys", String(n)); u.searchParams.set("start-after", after || s3dir(c) + "201"); // 番号が200で始まるもの（移動天体・星団用の特別な枠）は、補正した光度曲線がないので飛ばす
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(60000) }); if (!res.ok) throw new Error("HTTP " + res.status);
      const t = await res.text(), keys = [...t.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
      return { keys, more: /<IsTruncated>true/.test(t) };
    } catch (e) { if (i >= 3) throw e; await C.sleep(5000 * (i + 1)); }
  }
}
function item(key, c) {
  const m = /ktwo(\d{9})-c\d+_llc\.fits$/.exec(key); if (!m) return null;
  const e = m[1], f = `hlsp_everest_k2_llc_${e}-c${c}_kepler_v2.0_lc.fits`;
  return { epic: e, pdc: S3 + key, ev: `${EV}c${c}/${e.slice(0, 4)}00000/${e.slice(4)}/${f}` };
}
// TESS入力カタログ（TIC）から、星の番号・大きさ・温度を引く
async function star(ra, dec, kepmag) {
  const req = { service: "Mast.Catalogs.Tic.Cone", format: "json", params: { ra, dec, radius: 12 / 3600 }, columns: "*" };
  for (let i = 0; ; i++) {
    try {
      const res = await fetch("https://mast.stsci.edu/api/v0/invoke?request=" + encodeURIComponent(JSON.stringify(req)), { signal: AbortSignal.timeout(90000) });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const j = await res.json(); if (j.status !== "COMPLETE") throw new Error(j.msg || j.status);
      const near = j.data.filter((x) => x.disposition !== "DUPLICATE" && x.disposition !== "ARTIFACT" && Number.isFinite(x.Tmag)).sort((a, b) => a.dstArcSec - b.dstArcSec);
      const s = near.find((x) => x.dstArcSec < 4 && (!(kepmag > 0) || Math.abs(x.Tmag - kepmag) < 2)) || null;
      return { s, near: near.filter((x) => x !== s).map((x) => ({ id: String(x.ID), tmag: x.Tmag, sep: x.dstArcSec })) };
    } catch (e) { if (i >= 2) throw e; await C.sleep(5000 * (i + 1)); }
  }
}
const THRUST = 0.24520; // 姿勢を直す噴射の間隔（約5.9時間）[日]
function k2Flags(r) {
  const P = r.best.period, n = Math.round(P / THRUST), o = r.signals.find((x) => x.idx === r.sigIdx).other, out = [];
  if (P < 3 && Math.abs(P - n * THRUST) < 0.01 && r.vet.depth < 0.005) out.push(`周期が姿勢を直す噴射の間隔（5.9時間）の${n}倍：装置の影響の可能性`);
  // 同じ深さなら4σ以上で見えるはずの精度があるのに、見えないとき
  if (!o || (o.depth < 0.25 * r.vet.depth && Math.abs(o.depth / o.snr) < 0.25 * r.vet.depth)) out.push(`もう一方の光度曲線では減光がはっきりしない（深さ ${C.fmt(o && o.depth * 1e6, 0)} ppm、S/N ${C.fmt(o && o.snr, 1)}）`);
  if (r.vet.mes < 10 && !r.siblingOf) out.push(`信号が弱い（MES ${C.fmt(r.vet.mes, 1)}。K2では10以上を★候補とする）`); // 8のままだと、★候補が約700星に1件出て多すぎた。既知の惑星がある星の別の信号は、本物の見込みが高いので8のまま
  const need = 2 * r.vet.depth, sus = r.near.filter((x) => Number.isFinite(x.tmag) && 10 ** (-0.4 * (x.tmag - r.tmag)) > need);
  if (sus.length) out.push(`12″以内に、明るさが半分になる食で減光を説明できる別の星がある（TIC ${sus[0].id}、${C.fmt(sus[0].sep, 0)}″、${C.fmt(sus[0].tmag, 1)}等）`);
  return out;
}
async function judge(it, camp, msg) {
  if (!msg.strong) return null;
  const m = msg.summary, { s, near } = await star(m.ra, m.dec, m.kepmag);
  const r = { tic: s ? String(s.ID) : "0", epic: it.epic, mission: "K2", sector: name(camp), url: it.ev, pdc: it.pdc, ...m, near, at: Date.now(),
    tmag: s ? s.Tmag : m.kepmag, teff: s ? s.Teff : null, rStar: s ? s.rad : null, logg: s ? s.logg : null, crowd: NaN };
  if (r.tic === "0") r.tic = "EPIC" + it.epic; // TICに見つからない星。番号の取り違えを防ぐため、形を変えておく
  for (const x of r.signals) x.vet.flags = x.vet.flags.slice();
  r.signals = r.signals.filter((x) => C.okSignal(x));
  const use = async (x, net) => { C.useSignal(r, x.idx); r.vet.flags0 = r.vet.flags0 || [...r.vet.flags, ...k2Flags(r)]; await C.enrich(r, net); };
  let x = r.signals[0]; await use(x, false);
  if (r.cls.cls === "known") { const y = r.signals.find((q) => !C.isKnownSig(r, q.best.period)); if (y) { const P = r.best.period; r.siblingOf = P; x = y; await use(y, false); } }
  if (r.cls.cls === "cand") await use(x, true); // 注意点のないものだけ、Gaia・VSX・SIMBADに照会する
  r.full = r.cls.cls === "cand" || r.cls.cls === "rev";
  return r;
}
module.exports = { CAMPAIGNS, name, page, item, judge };
