// カタログの照会と判定（拡張機能 TESS Planet Hunter v2.1 の app.js から、画面に関係しない部分を取り出したもの）
const BLS = require("../engine/bls.js"), JUDGE = require("../engine/judge.js");
globalThis.BLS = BLS; globalThis.FITS = require("../engine/fits.js");
const DEEP = require("../engine/deep.js");
const runCtl = null;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const TAP = "https://exoplanetarchive.ipac.caltech.edu/TAP/sync?format=json&query=";
async function fetchT(url, ms = 30000) {
  const ctl = runCtl;
  for (let attempt = 0; ; attempt++) {
    const sigs = [AbortSignal.timeout(ms)];
    if (ctl) sigs.push(ctl.signal);
    try {
      const res = await fetch(url, { signal: AbortSignal.any(sigs) });
      if (attempt || !(res.status >= 500 || res.status === 429)) return res;
    } catch (e) { if (attempt || e.name !== "TypeError" || (ctl && ctl.signal.aborted)) throw e; }
    await sleep(4000);
  }
}

function fmt(x, d) { return x != null && isFinite(x) ? (+x).toFixed(d) : "—"; }
async function tap(q) {
  const res = await fetchT(TAP + encodeURIComponent(q));
  if (!res.ok) throw new Error(`カタログ照会に失敗（HTTP ${res.status}）`);
  return res.json();
}
// v2.1: TOIと確認済み惑星の一覧は、星ごとに聞かず、まとめて1回だけ取り寄せる（合計約2MB、12時間ごとに取り直す）。
// 取れなかったときは、これまでどおり星ごとに照会し、10分後に一覧を取り直す
let planetMap = null, planetAt = 0, planetErrAt = 0, planetP = null;
function loadPlanets() {
  if ((planetMap && Date.now() - planetAt < 12 * 3600e3) || Date.now() - planetErrAt < 600e3) return Promise.resolve();
  return planetP || (planetP = (async () => {
    try {
      const get = async (q) => { const res = await fetchT(TAP + encodeURIComponent(q), 90000); if (!res.ok) throw new Error("HTTP " + res.status); return res.json(); };
      const [toi, pl] = await Promise.all([get("select toi,tid,pl_orbper,tfopwg_disp from toi"), get("select tic_id,pl_name,pl_orbper from pscomppars")]);
      if (!(toi.length > 5000 && pl.length > 4000)) throw new Error("一覧が短すぎる");
      const map = new Map(), put = (tic, x) => { if (!map.has(tic)) map.set(tic, []); map.get(tic).push(x); };
      for (const r of toi) put(String(r.tid), { name: `TOI-${r.toi}`, P: r.pl_orbper, disp: r.tfopwg_disp });
      for (const r of pl) { const m = /(\d+)/.exec(r.tic_id || ""); if (m) put(String(+m[1]), { name: r.pl_name, P: r.pl_orbper, disp: "確認済み惑星" }); }
      planetMap = map; planetAt = Date.now();
    } catch (e) { if (runCtl && runCtl.signal.aborted) return; planetErrAt = Date.now(); console.warn("惑星の一覧", e); }
  })().finally(() => { planetP = null; }));
}
async function catalogCheck(tic, period) {
  const out = { known: false, text: "なし", items: [] };
  try {
    await Promise.all([loadPlanets(), loadCtoi()]);
    if (planetMap) out.items.push(...(planetMap.get(String(tic)) || []).map((x) => ({ ...x })));
    else {
      const [toi, pl] = await Promise.all([
        tap(`select toi,pl_orbper,tfopwg_disp from toi where tid=${tic}`),
        tap(`select pl_name,pl_orbper from pscomppars where tic_id='TIC ${tic}'`),
      ]);
      for (const r of toi) out.items.push({ name: `TOI-${r.toi}`, P: r.pl_orbper, disp: r.tfopwg_disp });
      for (const r of pl) out.items.push({ name: r.pl_name, P: r.pl_orbper, disp: "確認済み惑星" });
    }
    for (const c of (ctoiMap && ctoiMap.get(String(tic))) || []) out.items.push({ name: c.name, P: c.P, disp: "コミュニティTOI" });
    if (ctoiErr) out.ctoiError = true;
  } catch (e) {
    if (runCtl && runCtl.signal.aborted) throw e;
    out.text = "照会失敗"; out.error = true; return out;
  }
  if (out.items.length) {
    out.known = true;
    out.sameSignal = out.items.some((it) => it.P && [0.5, 1, 2, 3, 1 / 3].some((k) => Math.abs(period / it.P - k) < 0.01 * k));
    out.text = out.items.map((it) => `${it.name}${isFinite(it.P) && it.P > 0 ? `（${(+it.P).toFixed(3)}日${it.disp ? "・" + it.disp : ""}）`
      : `（周期なし・単発の減光として登録${isFinite(it.depth) ? "、深さ " + Math.round(it.depth) + " ppm" : ""}）`}`).join(", ");
    if (!out.sameSignal) out.text += out.items.some((it) => isFinite(it.P) && it.P > 0) ? " ※周期は不一致" : " ※周期が登録されていないので、同じ信号か要確認";
  }
  return out;
}

// ---------- 変光星カタログ・天体データベース ----------
// VSX（AAVSO 国際変光星カタログ）本体の検索 API を使う（VizieR の写しは古く、見落としがあったため）
const VSX_API = "https://vsx.aavso.org/index.php?view=api.list&format=json";
const RADIUS_AS = 40; // 検索半径［秒角］（TESS の画素2つ分）
function angDistAs(ra1, de1, ra2, de2) {
  const r = Math.PI / 180, d1 = de1 * r, d2 = de2 * r;
  const c = Math.sin(d1) * Math.sin(d2) + Math.cos(d1) * Math.cos(d2) * Math.cos((ra1 - ra2) * r);
  return Math.acos(Math.min(1, Math.max(-1, c))) / r * 3600;
}
function deepFind(o, out = []) {
  if (Array.isArray(o)) o.forEach((x) => deepFind(x, out));
  else if (o && typeof o === "object") {
    const ks = Object.keys(o);
    if (ks.some((k) => /^name$/i.test(k))) out.push(o); else ks.forEach((k) => deepFind(o[k], out));
  }
  return out;
}
const pick = (o, re) => { for (const k of Object.keys(o)) if (re.test(k)) return o[k]; };
const samePer = (a, b) => isFinite(a) && isFinite(b) && [0.5, 1, 2, 3, 1 / 3].some((k) => Math.abs(a / b - k) < 0.01 * k);

// VSXは短い間隔で続けて聞くと断られるので、1件ずつ順番に、間をあけて照会する。失敗したら待って2回までやり直す
let vsxChain = Promise.resolve();
function vsxCheck(ra, dec, period) {
  const job = vsxChain.then(async () => {
    let r;
    for (let i = 0; i < 3; i++) { r = await vsxOnce(ra, dec, period); await sleep(r.error ? 8000 * (i + 1) : 1200); if (!r.error || r.text === "位置不明") break; }
    return r;
  });
  vsxChain = job.catch(() => {});
  return job;
}
async function vsxOnce(ra, dec, period) {
  const out = { found: false, text: "なし", items: [] };
  if (!isFinite(ra) || !isFinite(dec)) { out.text = "位置不明"; out.error = true; return out; }
  const url = `${VSX_API}&ra=${ra.toFixed(5)}&dec=${dec.toFixed(5)}&radius=${(RADIUS_AS / 3600).toFixed(5)}`;
  let j;
  try {
    const res = await fetchT(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    j = await res.json();
    if (!j || !("VSXObjects" in j)) throw new Error("形式が違う");
  } catch (e) {
    if (runCtl && runCtl.signal.aborted) throw e;
    out.text = `VSX照会失敗（${e.message || e}）`; out.error = true; return out; // 失敗を「なし」と扱わない
  }
  out.items = deepFind(j.VSXObjects).map((o) => {
    const x = { oid: pick(o, /^oid$/i), name: pick(o, /^name$/i), type: pick(o, /variabilitytype|^type$/i),
      P: parseFloat(pick(o, /^period$/i)), ra: parseFloat(pick(o, /^ra/i)), dec: parseFloat(pick(o, /^dec/i)) };
    x.r = isFinite(x.ra) && isFinite(x.dec) ? angDistAs(ra, dec, x.ra, x.dec) : NaN;
    return x;
  }).filter((x) => x.name && !/^EP$/i.test(String(x.type || "").trim())).sort( // EP＝惑星の通過。変光星ではないので除く（v2.1）
    (a, b) => (a.r || 0) - (b.r || 0));
  if (out.items.length) {
    out.found = true;
    out.samePeriod = samePer(period, out.items[0].P);
    out.text = out.items.slice(0, 3).map((x) => `${x.name}［${x.type || "?"}${isFinite(x.P) ? "・" + x.P + "日" : ""}${isFinite(x.r) ? "・" + fmt(x.r, 0) + "″" : ""}］`).join(", ");
  }
  return out;
}

// SIMBAD（天体データベース）で、変光星として分類されているか
// TAP の決まりどおり LANG=ADQL（大文字）。v1.3 は小文字で、照会がすべて失敗していた可能性がある
// v2.0: 本家（CDS）が止まっているときは、ハーバードの写しに聞く。一度つながったほうを続けて使う
const SIMBAD_HOSTS = ["https://simbad.harvard.edu/simbad", "https://simbad.cds.unistra.fr/simbad"];
const simbadErr = {}; // サーバーごとの最後の失敗（実行の記録に出す）
let simbadHost = 0;
async function simbadFetch(q) {
  let last;
  for (let i = 0; i < SIMBAD_HOSTS.length; i++) {
    const h = (simbadHost + i) % SIMBAD_HOSTS.length;
    try {
      const res = await fetchT(`${SIMBAD_HOSTS[h]}/sim-tap/sync?REQUEST=doQuery&LANG=ADQL&FORMAT=json&QUERY=${encodeURIComponent(q)}`);
      if (res.ok) { simbadHost = h; return res; }
      last = res;
    } catch (e) { simbadErr[SIMBAD_HOSTS[h]] = String(e.cause && e.cause.code || e.message); if (i === SIMBAD_HOSTS.length - 1 && !last) throw e; }
  }
  return last;
}
// v2.0: Gaia DR3 で、連星の軌道や視線速度の大きな変化がないか調べる
async function gaiaCheck(ra, dec, tmag) {
  if (!isFinite(ra) || !isFinite(dec) || ra == null || dec == null) return { found: false, error: true, text: "位置不明" };
  try {
    const res = await fetchT("https://gea.esac.esa.int/tap-server/tap/sync?REQUEST=doQuery&LANG=ADQL&FORMAT=json&QUERY=" + encodeURIComponent(JUDGE.gaiaQuery(ra, dec)), 60000);
    if (!res.ok) throw new Error("HTTP " + res.status);
    return JUDGE.parseGaia(await res.text(), ra, dec, tmag);
  } catch (e) {
    if (runCtl && runCtl.signal.aborted) throw e;
    return { found: false, error: true, text: `Gaia照会失敗（${e.message || e}）` };
  }
}
function gaiaText(g) {
  if (!g) return "未照会（「カタログ照会をやり直す」で調べられる）";
  if (g.error) return g.text;
  if (!g.found) return "対応する星が見つからない";
  const o = g.orbits.map((x) => `${x.type} 周期 ${fmt(x.P, 5)} 日${isFinite(x.K) && x.K != null ? `・視線速度の半振幅 ${fmt(x.K, 1)} km/s` : ""}${isFinite(x.e) && x.e != null ? `・離心率 ${fmt(x.e, 2)}` : ""}`);
  return `Gaia DR3 ${g.id}、G ${fmt(g.g, 2)}、RUWE ${fmt(g.ruwe, 2)}、連星の軌道 ${o.length ? o.join(" / ") : g.nss ? "なし（連星の印だけあり）" : "なし"}、` +
    `視線速度の振れ幅 ${g.rvAmp > 0 ? `${fmt(g.rvAmp, 0)} km/s（${g.rvN}回${JUDGE.rvBig(g) ? "、はっきり変動" : ""}）` : "データなし"}`;
}
const VAR_OTYPES = new Set(["V*", "Ro*", "EB*", "Pu*", "dS*", "gD*", "RR*", "BY*", "RS*", "Er*", "Ir*", "El*", "LP*", "Mi*", "sr*",
  "Ce*", "cC*", "WV*", "SX*", "a2*", "bC*", "sg*", "Fl*", "Or*", "TT*", "WU*", "AL*", "bL*", "s*r", "s*b", "s*y", "RV*", "ZZ*", "C*", "S*"]);
async function simbadCheck(ra, dec) {
  const out = { found: false, isVar: false, text: "なし" };
  if (!isFinite(ra) || !isFinite(dec)) { out.text = "位置不明"; out.error = true; return out; }
  const q = `SELECT TOP 3 main_id, otype, DISTANCE(POINT('ICRS',ra,dec),POINT('ICRS',${ra},${dec}))*3600 AS d FROM basic ` +
    `WHERE CONTAINS(POINT('ICRS',ra,dec),CIRCLE('ICRS',${ra},${dec},${(20 / 3600).toFixed(6)}))=1 ORDER BY d`;
  try {
    const res = await simbadFetch(q);
    if (!res.ok) {
      // 失敗の理由を残す（v1.4）：画面の「SIMBAD照会失敗」に HTTP の番号と最初の一文を付ける
      const body = (await res.text().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
      throw new Error(`HTTP ${res.status}${body ? " " + body : ""}`);
    }
    const j = await res.json();
    const rows = (j.data || []).map((r) => ({ id: String(r[0]).trim(), otype: String(r[1]).trim(), d: +r[2] }));
    if (rows.length) {
      out.found = true;
      out.rows = rows;
      out.isVar = VAR_OTYPES.has(rows[0].otype);
      out.text = rows.map((x) => `${x.id}（${x.otype}・${fmt(x.d, 0)}″）`).join(", ");
    }
  } catch (e) {
    if (runCtl && runCtl.signal.aborted) throw e;
    out.text = `SIMBAD照会失敗（${e.message || e}）`; out.error = true;
  }
  return out;
}

// ExoFOP のコミュニティTOI（CTOI）一覧（1回だけ取得して使い回す）
// v1.9: 一度失敗しても10分後にまた取りに行く（v1.8は、最初に1回失敗すると画面を開き直すまでCTOIと照合できないままだった）。
// 何本もの流れが同時に呼んでも、ダウンロードは1回だけ
let ctoiMap = null, ctoiErr = false, ctoiErrAt = 0, ctoiP = null;
function loadCtoi() {
  if (ctoiMap || (ctoiErr && Date.now() - ctoiErrAt < 600e3)) return Promise.resolve();
  return ctoiP || (ctoiP = fetchCtoi().finally(() => { ctoiP = null; }));
}
async function fetchCtoi() {
  try {
    const res = await fetchT("https://exofop.ipac.caltech.edu/tess/download_ctoi.php?sort=ctoi&output=pipe", 60000);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const lines = (await res.text()).split(/\r?\n/).filter(Boolean);
    // 列は見出しの名前で探す（1列目は「TIC ID」で、CTOI番号「258918835.01」は2列目。v1.3はここを読み違えて全件を見落としていた）
    const head = lines[0].split("|").map((x) => x.trim());
    const iTic = head.findIndex((h) => /^tic\s*id$/i.test(h));
    const iCtoi = head.findIndex((h) => /^ctoi$/i.test(h));
    const iP = head.findIndex((h) => /^period/i.test(h));
    const iDep = head.findIndex((h) => /^depth\s*ppm$/i.test(h));
    if (iCtoi < 0 && iTic < 0) throw new Error("CTOI一覧の見出しが読めません");
    const map = new Map();
    for (const l of lines.slice(1)) {
      const c = l.split("|");
      const ctoi = (c[iCtoi >= 0 ? iCtoi : iTic] || "").trim();
      const m = /^(\d+)/.exec(iTic >= 0 ? (c[iTic] || "").trim() : ctoi);
      if (!m) continue;
      const tic = String(parseInt(m[1], 10));
      if (!map.has(tic)) map.set(tic, []);
      map.get(tic).push({ name: `CTOI ${ctoi || tic}`, P: iP >= 0 ? parseFloat(c[iP]) : NaN,
        depth: iDep >= 0 ? parseFloat(c[iDep]) : NaN });
    }
    if (!map.size) throw new Error("CTOI一覧が空です");
    ctoiMap = map; ctoiErr = false;
  } catch (e) {
    if (runCtl && runCtl.signal.aborted) throw e;
    ctoiErr = true; ctoiErrAt = Date.now();
  }
}

const isStrong = (r) => JUDGE.isStrong(r.best, r.vet); // 基準は judge.js
// 差分画像か、深さと混入量の連動で「近くの別の星」とわかったもの（v1.5）
const isBlend = (r) => !!(r.deep && r.deep.kind !== "var" && DEEP.deepFlags(r.deep).some((f) => /^差分画像で減光源|混入量と連動|誤検出と判定（重心のずれ|別の天体と周期が一致）/.test(f)));
const isWave = (r) => JUDGE.isWave(r.vet);
function varLabel(r) {
  if (r.vsx && r.vsx.found) return { label: "変光星（既知）", cls: "var" };
  // v1.7: 詳しく確認（全セクターの周期・変光している画素）の結果
  const vd = r.deep && r.deep.kind === "var" ? r.deep : null;
  if (vd && DEEP.isVarBlend(vd)) return { label: "変光星（別の星）", cls: "var" };
  if (vd && DEEP.isVarUnconfirmed(vd)) return { label: "変光星（要注意）", cls: "var" };
  if (r.varWarn && r.varWarn.length) return { label: "変光星（要注意）", cls: "var" };
  if (vd && r.simbad && r.simbad.isVar) return { label: "変光星（VSX未登録・文献あり・確認済み）", cls: "varnew" };
  if (vd) return { label: "変光星（未登録・確認済み）", cls: "varnew" };
  if (r.simbad && r.simbad.isVar) return { label: "変光星（VSX未登録・文献あり）", cls: "varnew" };
  if ((r.vsx && r.vsx.error) || !r.vsx) return { label: "変光星（未登録?）", cls: "varnew" };
  return { label: "変光星（未登録）", cls: "varnew" };
}
// 食連星。VSXに登録がなければ、新しい変光星として届け出られる可能性がある（v2.0）
const ebNew = (r) => r.cls.cls === "eb" && !!(r.vsx && !r.vsx.found && !r.vsx.error);
const ebLabel = (r, why) => ({ label: `食連星（${why}）${r.vsx && r.vsx.found ? "・VSX既知" : ""}`, cls: "eb" });
function classify(r) {
  const v = r.vet;
  const strong = isStrong(r);
  if (r.absurd) return { label: "—", cls: "" };
  if (strong && !isWave(r)) {
    if (r.cat && r.cat.known && r.cat.sameSignal) return { label: "既知", cls: "known" };
    if (isBlend(r)) return { label: "別の星（混入）", cls: "blend" }; // v1.5: 詳しく確認で近くの別の星の減光とわかったもの
    if (r.deep && r.deep.combined && r.deep.combined.oddEvenSig > 3) return ebLabel(r, "周期2倍"); // v1.6
    const ev = JUDGE.evidence(r);
    if (ev.eb) return ebLabel(r, ev.eb.why); // v2.0
    if (r.vsx && r.vsx.found) return { label: "要確認", cls: "rev" }; // 既知の変光星（食連星など）の上
    if (v.flags.length || ev.flags.length) return { label: "要確認", cls: "rev" };
    if ((r.deep && r.deep.incomplete) || (r.cat && (r.cat.error || r.cat.ctoiError)) || (r.vsx && r.vsx.error) || (r.gaia && r.gaia.error)) return { label: "★候補?", cls: "cand" };
    return { label: "★候補", cls: "cand" };
  }
  if (r.isVariable) return varLabel(r);
  return { label: "—", cls: "" };
}

// 判定に必要な照会と注意点づけ（新しい結果にも、保存済みの結果の照会やり直しにも使う）
// net が false のときは、手元の一覧（TOI・惑星・CTOI）だけで判定する（通信なしの下調べ）
async function enrich(r, net = true) {
  const s = r;
  if (!r.vet.flags0) r.vet.flags0 = r.vet.flags.filter((f) => !/^VSXに既知|^近くの星の光が大半|^SIMBAD/.test(f));
  r.vet.flags = r.vet.flags0.slice();
  const strong = isStrong(r);
  // v1.4: 恒星の大きさ・密度から見た継続時間の検査（保存済みの結果にも、照会のやり直しで付く）
  r.phys = BLS.physicalCheck(r.best, r.rStar, r.logg, r.vet.trap);
  if (strong) r.vet.flags.push(...r.phys.flags);
  // v1.4: 「詳しく確認」（全セクター・差分画像）の結果
  if (r.deep && r.deep.kind !== "var") r.vet.flags.push(...DEEP.deepFlags(r.deep));
  // v2.0: 熱い惑星の二次食として説明できる浅さなら、食連星の注意点にせず、参考として残す（本物のホットジュピターを落とさないように）
  r.notes = [];
  if (strong && JUDGE.secondaryFitsPlanet(r)) {
    const re = /^位相0\.5にも減光（二次食）|^全セクター合計で位相0\.5にも減光/, n = r.vet.flags.length;
    r.vet.flags = r.vet.flags.filter((f) => !re.test(f));
    if (r.vet.flags.length < n) r.notes.push("位相0.5に浅い減光があるが、熱い惑星が恒星の裏に隠れる二次食としても説明できる");
  }
  r.varDeepFlags = r.deep && r.deep.kind === "var" ? DEEP.varFlags(r.deep) : [];
  r.absurd = !!(r.variab && r.variab.ptp > 0.8); // 80%を超える変化は処理の異常
  r.isVariable = !r.absurd && ((r.variab && r.variab.isVar) || (strong && isWave(r)));
  r.varWarn = [];
  if (r.isVariable) {
    const ebLike = (strong && !isWave(r)) || (r.vet.depth > 0.01 && !(r.vet.shape && r.vet.shape.waveLike));
    r.varPeriod = ebLike ? r.best.period : r.variab.period;
    r.varType = BLS.guessType(r.variab, r.teff, r.best, r.vet);
    if (isFinite(r.crowd) && r.crowd < 0.5) r.varWarn.push(`近くの星の光が大半（CROWDSAP ${fmt(r.crowd, 2)}）：別の星の変光の可能性`);
    if (r.tmag > 16) r.varWarn.push("とても暗い（16等より暗い）：ノイズや混入の影響が大きい");
    if (r.varPeriod > 10.5) r.varWarn.push("周期が観測期間（約27日）の半分近い：1セクターでは確かめにくい");
    if (ebLike && r.vet.nTransits < 3) r.varWarn.push("食が2回以下：観測の区切りでの乱れの可能性");
  }
  if (strong && isFinite(r.crowd) && r.crowd < 0.5) r.vet.flags.push(`近くの星の光が大半（CROWDSAP ${fmt(r.crowd, 2)}）`);
  const jobs = [];
  if (net && strong && !isWave(r)) jobs.push(gaiaCheck(r.ra, r.dec, r.tmag).then((c) => (r.gaia = c))); // v2.0
  if (strong) jobs.push(catalogCheck(r.tic, s.best.period).then((c) => (r.cat = c)));
  if (net && (strong || r.isVariable)) {
    jobs.push(vsxCheck(r.ra, r.dec, r.varPeriod || s.best.period).then((c) => (r.vsx = c)));
    jobs.push(simbadCheck(r.ra, r.dec).then((c) => (r.simbad = c)));
  }
  await Promise.all(jobs);
  if (r.vsx && r.vsx.found && strong && !isWave(r)) r.vet.flags.push(`VSXに既知の変光星（${r.vsx.items[0].name}・${r.vsx.items[0].type || "?"}）として登録あり`);
  if (r.simbad && r.simbad.isVar && strong && !isWave(r) && !(r.vsx && r.vsx.found)) r.vet.flags.push(`SIMBADで変光星として分類（${r.simbad.rows[0].id}・${r.simbad.rows[0].otype}）`);
  if (strong && !isWave(r)) r.vet.flags.push(...JUDGE.evidence(r).flags);
  if (r.siblingOf) r.notes.push(`登録済みの惑星（周期 ${fmt(r.siblingOf, 4)} 日）とは別の信号`);
  r.cls = classify(r);
  return r;
}

// v2.1: 1つの星に複数の信号があるとき、どれを主な信号として表示・判定するかを切り替える
function useSignal(r, i) {
  const x = r.signals.find((q) => q.idx === i);
  r.sigIdx = i; r.best = x.best; r.vet = x.vet;
  r.rp = r.rStar && r.vet.depth > 0 ? Math.sqrt(r.vet.depth) * r.rStar * 109.1 : null;
  delete r.deep;
}
const okSignal = (x) => JUDGE.isStrong(x.best, x.vet) && !JUDGE.isWave(x.vet);
const isKnownSig = (r, P) => !!(r.cat && r.cat.items.some((it) => samePer(P, it.P)));

// この星のほかの信号の説明（詳細画面とAI精査用）
const otherSignals = (r) => (r.signals || []).filter((x) => x.idx !== r.sigIdx && okSignal(x)).map((x) =>
  `周期 ${fmt(x.best.period, 4)} 日・深さ ${fmt(x.vet.depth * 1e6, 0)} ppm・MES ${fmt(x.vet.mes, 1)}・${x.vet.nTransits}回${isKnownSig(r, x.best.period) ? "（登録済み）" : "（登録なし）"}`);


module.exports = { simbadErr, BLS, JUDGE, DEEP, fmt, sleep, samePer, loadPlanets, loadCtoi, vsxCheck, isStrong, isWave, isBlend, classify, enrich, useSignal, okSignal, isKnownSig, otherSignals, catalogReady: () => !!planetMap && !!ctoiMap };
