// TESSの2分間隔データを新しいセクターから順に全部調べ、候補を data/ に保存する。途中で止まっても、次の実行で続きから始める
//   node src/run.js            … 環境変数 MINUTES（既定120）分だけ進める
//   node src/run.js --check    … 既知の惑星 WASP-119 b を見つけられるかの自己点検だけ
const fs = require("fs"), path = require("path"), os = require("os");
const C = require("./core.js"), K2 = require("./k2.js"), { Pool } = require("./pool.js"), NET = require("../engine/net.js");
const DATA = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const num = (k, d) => (Number.isFinite(parseFloat(process.env[k])) ? parseFloat(process.env[k]) : d);
const { execFileSync } = require("child_process");
const START = Date.now(), END = START + num("MINUTES", 120) * 60e3, CHUNK = num("CHUNK", 1500), MAX_STARS = num("MAX_STARS", Infinity);
const VSX_MAX = num("VSX_MAX", 100); // 変光星のVSX照会は、1回の実行でこの件数まで（GitHubからは、150件ほど続けると断られた。候補の照会のぶんを残しておく）
const VSX_PER_CHUNK = 25;
const CPUS = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
const file = (...p) => path.join(DATA, ...p), sec4 = (s) => "s" + String(s).padStart(4, "0");
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { if (e.code === "ENOENT") return d; throw e; } };
const writeJ = (f, x, sp) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + ".tmp", JSON.stringify(x, (k, v) => (typeof v === "number" && !Number.isInteger(v) ? +v.toPrecision(k === "t0" || k === "period" || k === "epochMin" || k === "epochMax" || k === "ra" || k === "dec" || k === "srcRa" || k === "srcDec" ? 12 : 5) : v), sp)); fs.renameSync(f + ".tmp", f); };
const log = (...a) => console.log(`[${((Date.now() - START) / 60e3).toFixed(1)}分]`, ...a);

const state = readJ(file("state.json"), { sectors: {}, failed: [], runs: [] });
let seen = readJ(file("checked.json"), {});   // 詳しく確認した信号: TIC -> [{P, label, sector}]。別のセクターで同じ信号が出ても、やり直さない
let index = readJ(file("index.json"), []);      // 画面用の一覧
const tally = { stars: 0, k2: 0, failed: 0, cand: 0, deep: 0, blend: 0, rev: 0, varnew: 0, bytes: 0 };
let vsxLeft = VSX_MAX;

async function getText(url) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.text();
    } catch (e) { if (i >= 3) throw e; await C.sleep(10000 * (i + 1)); }
  }
}
async function sectorList(s) {
  const txt = await getText(`https://archive.stsci.edu/missions/tess/download_scripts/sector/tesscurl_sector_${s}_lc.sh`);
  if (!txt) return null;
  const m = new Map();
  for (const x of txt.matchAll(/(https:\/\/\S+?-(\d{16})-\d{4}-[a-z]_lc\.fits)/g)) m.set(x[2], { url: x[1], tic: String(parseInt(x[2], 10)) });
  return [...m.values()];
}

// ---- 1つの星 ----
const CSV = ["判定", "TIC", "セクター", "RA", "Dec", "TESS等級", "周期_日", "T0_BTJD", "継続時間_時間", "深さ_ppm", "推定半径_地球", "MES", "SNR", "回数", "変光周期_日", "変光の全振幅_%", "推定の型", "カタログ", "注意点"];
const csvLine = (r) => [r.cls.label, r.tic, r.sector, C.fmt(r.ra, 5), C.fmt(r.dec, 5), C.fmt(r.tmag, 2), C.fmt(r.best.period, 5), C.fmt(r.best.t0, 4), C.fmt(r.best.duration * 24, 2), C.fmt(r.vet.depth * 1e6, 0), C.fmt(r.rp, 2),
  C.fmt(r.vet.mes, 1), C.fmt(r.vet.snr, 1), r.vet.nTransits, r.isVariable ? C.fmt(r.varPeriod, 6) : "", r.variab ? C.fmt(r.variab.ptp * 100, 2) : "", r.isVariable ? r.varType : "",
  [r.cat && r.cat.known ? r.cat.text : "", r.vsx && r.vsx.found ? "VSX: " + r.vsx.text : ""].filter(Boolean).join(" / "), [...r.vet.flags, ...(r.isVariable ? r.varWarn : [])].join(" / ")]
  .map((x) => `"${String(x).replace(/"/g, '""')}"`).join(",");

async function judge(item, sector, msg, deepPool) {
  const r = { tic: item.tic, sector, url: item.url, ...msg.summary, at: Date.now() };
  const ok = r.signals.filter(C.okSignal);
  if (!ok.length && !(r.variab && r.variab.isVar)) return null;
  r.signals = ok.length ? r.signals.filter((x) => x.idx === 0 || C.okSignal(x)) : r.signals.slice(0, 1);
  C.useSignal(r, ok.length ? ok[0].idx : 0);
  await C.enrich(r, false);
  if (r.cls.cls === "known" && ok.length > 1 && !r.cat.items.some((it) => /^F[PA]$/.test(it.disp || "") && C.samePer(r.best.period, it.P))) {
    const x = ok.find((q) => q.idx !== r.sigIdx && !C.isKnownSig(r, q.best.period));
    if (x) { r.siblingOf = r.best.period; C.useSignal(r, x.idx); await C.enrich(r, false); }
  }
  if (r.signals.length < 2) delete r.signals;
  if (r.cls.cls !== "cand") return r;
  // 注意点のない信号だけ、Gaia・VSX・SIMBADに照会し、残ったものを全セクターと差分画像で確認する
  const old = (seen[r.tic] || []).find((x) => C.samePer(x.P, r.best.period));
  if (old) { r.again = true; r.cls = { label: `${old.label}（セクター${old.sector}で確認済み）`, cls: "again" }; return r; }
  await C.enrich(r);
  if (r.cls.cls !== "cand") return r;
  tally.deep++;
  for (let i = 0; i < 2; i++) {
    try {
      const m = await deepPool.run({ tic: r.tic, period: r.best.period, t0: r.best.t0, duration: r.best.duration, sector });
      r.deep = m.result; delete r.deepError; tally.bytes += m.result.bytes || 0;
      if (!r.deep.incomplete) break;
    } catch (e) { r.deepError = e.message; }
    if (Date.now() > END + 10 * 60e3) break;
  }
  await C.enrich(r);
  if (r.deepError && !r.deep) r.cls = { label: "★候補?", cls: "cand" };
  if (r.deep && !r.deep.incomplete) (seen[r.tic] = seen[r.tic] || []).push({ P: +r.best.period.toFixed(5), label: r.cls.label, sector });
  if (r.cls.cls === "blend") tally.blend++;
  r.full = r.cls.cls === "cand" || r.cls.cls === "rev"; // 詳しく確認まで進んで残ったものは、すべての数値を残す
  return r;
}

// ---- まとまった数の星 ----
async function runChunk(sector, items, lcPool, deepPool) {
  const rows = [], failed = [];
  await Promise.all(items.map(async (item) => {
    let msg;
    for (let i = 0; i < 3 && !msg; i++) {
      try { msg = await lcPool.run({ url: item.url }); }
      catch (e) { if (/HTTP 40[34]|有効なデータ点が少なすぎ|見つかりません/.test(e.message)) return; if (i === 2) { failed.push(item); return; } await C.sleep(5000 * (i + 1) ** 2); }
    }
    tally.stars++; tally.bytes += msg.bytes || 0;
    try { const r = await judge(item, sector, msg, deepPool); if (r) rows.push(r); }
    catch (e) { console.warn("判定に失敗", item.tic, e.message); failed.push(item); }
  }));
  // 未登録らしい変光星は、変化の大きいものから順に、間をあけてVSXに照会する
  const vars = rows.filter((r) => r.cls.cls === "varnew" && r.variab.ptp >= 0.01).sort((a, b) => b.variab.ptp - a.variab.ptp);
  let per = VSX_PER_CHUNK; // 変光星の照会で探索が止まらないよう、まとまりごとの件数も抑える
  for (const r of vars) {
    if (vsxLeft <= 0 || per-- <= 0 || Date.now() > END) break;
    vsxLeft--; const v = await C.vsxCheck(r.ra, r.dec, r.varPeriod);
    if (v.error) { console.warn("変光星のVSX照会を中断:", v.text); vsxLeft = 0; break; } // つながらないときは無理に続けない
    r.vsx = v; r.cls = C.classify(r);
  }
  for (const r of rows) if (r.cls.cls === "varnew" && !r.vsx) r.cls = { label: "変光星（VSX未照会）", cls: "varq" };
  return { rows, failed };
}
// ---- K2 ---- TESSで調べるものが残っていないときだけ、残り時間で進める。新しいセクターが公開されると、次の実行ではTESSが先になる
async function runK2() {
  state.k2 = state.k2 || {};
  const pool = new Pool("k2worker.js", Math.max(1, CPUS), 3, 400e3), N = num("K2_CHUNK", 400);
  try {
    for (const c of K2.CAMPAIGNS) {
      const id = K2.name(c), st = state.k2[id] || (state.k2[id] = { done: 0, none: 0, last: "" });
      while (!st.finished && Date.now() < END && tally.stars + tally.k2 < MAX_STARS) {
        const { keys, more } = await K2.page(c, st.last, N), rows = []; let bad = 0, none = 0, lost = 0;
        const items = keys.map((k) => K2.item(k, c)).filter(Boolean);
        await Promise.all(items.map(async (it) => {
          let msg;
          try { msg = await pool.run({ ev: it.ev, pdc: it.pdc }); }
          catch (e) { if (/HTTP 404|有効なデータ点が少なすぎ|reading 'best'/.test(e.message)) none++; else { bad++; console.warn("K2", it.epic, e.message); } return; }
          tally.k2++; tally.bytes += msg.bytes;
          try { const r = await K2.judge(it, c, msg); if (r) rows.push(r); } catch (e) { lost++; console.warn("K2の判定に失敗", it.epic, e.message); }
        }));
        if (bad + lost > items.length / 2) throw new Error(`K2の失敗が多いので中止（${bad + lost}/${items.length}）`); // 進めずに終わり、次の実行でこの続きから
        st.done += items.length - none; st.none += none; st.failed = (st.failed || 0) + bad + lost; tally.failed += bad + lost; if (keys.length) st.last = keys[keys.length - 1];
        if (!more) st.finished = true;
        save(id, rows); log(`${id}: ${st.done}星（補正データなし ${st.none}、失敗 ${st.failed}）、★候補 計${tally.cand}`);
      }
      if (Date.now() >= END || tally.stars + tally.k2 >= MAX_STARS) break;
    }
  } finally { await pool.close(); }
}
// ★候補を、AIの精査待ちに入れる（data/ai/queue/）。結果は data/ai/result/ に入る
function queueAI(r) {
  const id = `${sec4(r.sector)}-${r.tic}`, q = file("ai", "queue", id + ".md"), done = fs.existsSync(file("ai", "result", id + ".json"));
  if (C.forAI(r) && !done) { fs.mkdirSync(path.dirname(q), { recursive: true }); fs.writeFileSync(q, C.buildPlanetPrompt([r])); }
  else if (!C.forAI(r) && !done && fs.existsSync(q)) fs.unlinkSync(q); // 照会し直して★候補ではなくなった
  return C.forAI(r) || done ? id : null;
}
// AIの精査で、系外惑星ではない（食連星・変光星・混入・雑音など）とされたもの。一覧から外す（data/cand/ と精査の結果は残す）。
// 「すでに知られている」は、サイトで「発表済み」と表示するので外さない。条件は index.html の notPlanet と同じ
function notPlanetByAI(x) {
  if (!x.ai) return false;
  const q = readJ(file("ai", "result", x.ai + ".json"), null);
  return !!(q && q.verdict && !/有望な惑星候補|判断できない|すでに知られている/.test(q.verdict));
}
function dropNotPlanet() {
  const out = index.filter(notPlanetByAI);
  if (out.length) { index = index.filter((x) => !out.includes(x)); log(`AIの精査で惑星ではないとされた ${out.length} 件を一覧から外しました`); }
  return out.length;
}
// 一覧（data/index.json）の1行
const indexRow = (r, sector) => ({ tic: r.tic, ...(r.epic ? { epic: r.epic } : {}), sector, cls: r.cls.cls, label: r.cls.label, tmag: r.tmag, period: r.best.period, depth: r.vet.depth,
  rp: r.rp, mes: r.vet.mes, n: r.vet.nTransits, nSec: r.deep ? r.deep.sectors.length : 0, snrAll: r.deep && r.deep.combined ? r.deep.combined.snr : null, sib: !!r.siblingOf, flags: r.vet.flags, at: r.at, ai: queueAI(r) });
// 精査で「すでに知られている」とされたのに一覧にないもの（前の決まりで外したもの）を戻す
function restoreKnown() {
  const dir = file("ai", "result"); let n = 0;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const id = f.replace(/\.json$/, ""), q = readJ(path.join(dir, f), null);
    if (!q || !/すでに知られている/.test(q.verdict || "") || index.some((x) => x.ai === id)) continue;
    const r = readJ(file("cand", id.slice(0, id.lastIndexOf("-")) + ".json"), []).find((x) => x.tic === q.tic);
    if (r && (r.cls.cls === "cand" || r.cls.cls === "rev") && !index.some((x) => x.sector === r.sector && x.tic === r.tic)) { index.push(indexRow(r, r.sector)); n++; }
  }
  if (n) log(`発表済みの ${n} 件を一覧に戻しました`);
  return n;
}
function save(sector, rows) {
  const f = file("all", sec4(sector) + ".csv");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (!fs.existsSync(f)) fs.writeFileSync(f, "﻿" + CSV.join(",") + "\r\n");
  const keep = rows.filter((r) => r.cls.cls && r.cls.cls !== "blend" || r.full);
  if (keep.length) fs.appendFileSync(f, keep.map(csvLine).join("\r\n") + "\r\n");
  const full = rows.filter((r) => r.full);
  if (full.length) {
    const cf = file("cand", sec4(sector) + ".json"), keys = new Set(full.map((r) => r.tic));
    writeJ(cf, [...readJ(cf, []).filter((r) => !keys.has(r.tic)), ...full]);
    index = [...index.filter((x) => !(x.sector === sector && keys.has(x.tic))), ...full.map((r) => indexRow(r, sector))];
    dropNotPlanet(); // 調べ直したものに、もう精査の結果があるとき
  }
  for (const r of rows) { if (r.cls.cls === "cand") tally.cand++; if (r.cls.cls === "rev") tally.rev++; if (r.cls.cls === "varnew") tally.varnew++; }
  writeJ(file("index.json"), index); writeJ(file("checked.json"), seen); writeJ(file("state.json"), state, 1);
  pushNow();
}
// 途中の保存：PUSH_EVERY 分（GitHub Actions では30分。だいたい数セクターごと）ごとに、ここまでの結果を main に push する。
// 途中で止まっても、それまでの結果が残り、次の実行がその続きから始められる
const PUSH_EVERY = num("PUSH_EVERY", 0) * 60e3;
let lastPush = Date.now();
function pushNow() {
  if (!PUSH_EVERY || Date.now() - lastPush < PUSH_EVERY) return;
  lastPush = Date.now();
  try {
    execFileSync("bash", [path.join(__dirname, "save", "sync.sh")], { stdio: "inherit", timeout: 10 * 60e3 });
    // 取り込んだときに、ほかの変更（一覧の手直しなど）と合わさっているので、読み直して続ける。進み具合（state.json）は星さがしだけが書くので読み直さない
    index = readJ(file("index.json"), index); seen = readJ(file("checked.json"), seen);
    log("ここまでの結果を保存しました");
  } catch (e) { console.warn("途中の保存に失敗（次の機会か、最後にまとめて保存します）:", e.message); }
}

// 前回、カタログの照会に失敗して「★候補?」のままになっている候補を、照会し直す
async function recheck() {
  for (const x of index) if (x.ai === undefined) { // AIの精査を付ける前に見つけたもの
    const r = readJ(file("cand", sec4(x.sector) + ".json"), []).find((q) => q.tic === x.tic); x.ai = r ? queueAI(r) : null;
  }
  const list = index.filter((x) => /\?$/.test(x.label)).slice(0, 30);
  for (const x of list) {
    const f = file("cand", sec4(x.sector) + ".json"), all = readJ(f, []), r = all.find((q) => q.tic === x.tic);
    if (!r || !(r.deep || r.mission === "K2")) continue;
    await C.enrich(r);
    Object.assign(x, { cls: r.cls.cls, label: r.cls.label, flags: r.vet.flags, ai: queueAI(r) });
    for (const q of seen[r.tic] || []) if (C.samePer(q.P, r.best.period)) q.label = r.cls.label;
    if (r.cls.cls !== "cand" && r.cls.cls !== "rev") index = index.filter((q) => q !== x); // 食連星・既知などとわかった
    writeJ(f, all); log(`照会し直し TIC ${r.tic}: ${r.cls.label}`);
  }
  const restored = restoreKnown(), dropped = dropNotPlanet(); // 毎朝のAIの精査の結果を一覧に反映する
  if (list.length || dropped || restored) { writeJ(file("index.json"), index); writeJ(file("checked.json"), seen); }
}
async function main() {
  const lcPool = new Pool("worker.js", Math.max(1, CPUS), 5, 400e3), deepPool = new Pool("deepworker.js", 4, 1, 20 * 60e3);
  try {
    await Promise.all([C.loadPlanets(), C.loadCtoi()]);
    if (!C.planetsReady()) throw new Error("TOIと確認済み惑星の一覧を取得できません。既知の惑星を候補と間違えるので、今回は中止します");
    // CTOI（ExoFOP）だけ取れないときは止めない。候補は「★候補?」になり、次の実行の recheck で照会し直す（10分ごとに取り直しもする）
    if (!C.ctoiReady()) log("CTOIの一覧（ExoFOP）を取得できないので、候補は「★候補?」として進めます");
    await recheck();
    const max = num("SECTOR_MAX", 111 + Math.floor((Date.now() - Date.UTC(2026, 10, 26)) / (27 * 864e5)));
    // 前回、通信の失敗で調べられなかった星をやり直す
    const again = state.failed.splice(0); const bySec = {}; for (const x of again) (bySec[x.sector] = bySec[x.sector] || []).push(x);
    for (const s of Object.keys(bySec)) { const { rows } = await runChunk(+s, bySec[s], lcPool, deepPool); save(+s, rows); }
    for (let s = max; s >= 1 && Date.now() < END && tally.stars < MAX_STARS; s--) {
      const st = state.sectors[s] || (state.sectors[s] = { done: 0, total: 0 });
      if (st.finished) continue;
      const list = await sectorList(s);
      if (!list || !list.length) { delete state.sectors[s]; continue; } // まだ公開されていない
      st.total = list.length; log(`セクター${s}: ${st.done}/${st.total} から`);
      while (st.done < list.length && Date.now() < END && tally.stars < MAX_STARS) {
        const t = Date.now(), items = list.slice(st.done, st.done + CHUNK), { rows, failed } = await runChunk(s, items, lcPool, deepPool);
        // 半分以上が失敗したら、相手のサーバーか回線の障害。進めずに終わり、次の実行でこの続きから始める
        if (failed.length > items.length / 2) throw new Error(`失敗が多いので中止（${failed.length}/${items.length}）`);
        st.done += items.length; if (st.done >= list.length) { st.finished = true; st.at = new Date().toISOString(); }
        tally.failed += failed.length; state.failed.push(...failed.map((x) => ({ ...x, sector: s })));
        save(s, rows);
        log(`セクター${s}: ${st.done}/${st.total}（${(items.length / (Date.now() - t) * 1000).toFixed(1)}星/秒、★候補 計${tally.cand}、混入 計${tally.blend}、失敗 計${tally.failed}）`);
      }
    }
    if (Date.now() < END - 5 * 60e3 && tally.stars < MAX_STARS && !process.env.NO_K2) { await Promise.all([lcPool.close(), deepPool.close()]); await runK2(); }
  } finally {
    await Promise.all([lcPool.close(), deepPool.close()]);
    state.runs = [...state.runs, { at: new Date(START).toISOString(), minutes: +((Date.now() - START) / 60e3).toFixed(1), ...tally }].slice(-60);
    writeJ(file("state.json"), state, 1);
    const txt = `調べた星 ${tally.stars}${tally.k2 ? `＋K2 ${tally.k2}` : ""}、★候補 ${tally.cand}、要確認 ${tally.rev}、詳しく確認 ${tally.deep}（別の星の混入 ${tally.blend}）、未登録の変光星 ${tally.varnew}、失敗 ${tally.failed}、通信量 ${(tally.bytes / 1e9).toFixed(1)} GB`;
    const se = Object.entries(C.simbadErr); if (se.length) log("SIMBADの失敗:", se.map((x) => x.join(" ")).join(" / "));
    log(txt); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, txt + "\n");
  }
}
// 通信なしの自己点検：1回おきに時刻がずれる食連星だけを見分け、惑星は通すこと。周期の照合と、カタログのページの読み取り
function checkOffline() {
  const O = require("./origin.js"), must = (ok, what) => { if (!ok) throw new Error("自己点検に失敗: " + what); };
  const make = (shiftMin) => {
    const t = [], f = []; let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
    for (let x = 0; x < 81; x += 10 / 1440) {
      const e = Math.round((x - 2) / 3), d = Math.abs(x - 2 - 3 * e - (e % 2 ? 0.5 : -0.5) * shiftMin / 1440) * 24;
      t.push(x); f.push(1 - 0.003 * Math.min(1, Math.max(0, (1.5 - d) / 0.7)) + 0.0008 * rnd());
    }
    return C.BLS.parityTiming(t, f, { period: 3, t0: 2, duration: 2.5 / 24 });
  };
  const eb = make(30), pl = make(0);
  must(eb && eb.sig > 5 && Math.abs(eb.diffMin - 30) < 3, "1回おきの時刻のずれ"); must(pl && !C.DEEP.parityShift({ combined: { parity: pl } }), "惑星に時刻のずれを付けた");
  must(O.periodMatch(1.03005, 2.0598094, 1.5 / 24) === 0.5 && O.periodMatch(2.00344, 4.0051873, 4 / 24) === 0.5 && !O.periodMatch(2.1, 4.0051873, 4 / 24), "食連星との周期の照合");
  // 全面画像の測光：明るい隣の星と迷光のある画像から、0.1%の減光を正しい深さで取り出せること。位置の計算も確かめる
  const FFI = require("../engine/ffi.js"), n = 3000, W = 11, cut = { time: new Float64Array(n), quality: new Int32Array(n), flux: new Float32Array(n * W * W), nx: W, ny: W };
  let sd = 11; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647 - 0.5;
  for (let r = 0; r < n; r++) {
    const x = r / 144, e = Math.round((x - 1.3) / 3.1), dip = Math.abs(x - 1.3 - 3.1 * e) < 1.5 / 24 ? 1e-3 : 0; cut.time[r] = x;
    for (let k = 0; k < W * W; k++) { const X = k % W, Y = (k / W) | 0, g = (a, b) => Math.exp(-((X - a) ** 2 + (Y - b) ** 2) / 1.2); cut.flux[r * W * W + k] = 100 + 20 * Math.sin(x / 2) * (1 + X / 20) + 1500 * (1 - dip) * g(5, 5) + 6000 * g(1.5, 5) * (1 + 2e-3 * Math.sin(x)) + 2 * rnd(); }
  }
  const fc = FFI.checkCurve(FFI.photometry(cut, { x: 5, y: 5 }), 3.1, 3 / 24);
  must(Math.abs(fc.depth - 1e-3) < 2e-4 && Math.abs(fc.period - 3.1) < 0.01 && FFI.isSeen(fc, 1e-3), "全面画像の測光");
  const h = { CRPIX1: 6, CRPIX2: 6, CRVAL1: 37.5, CRVAL2: 48.7, PC1_1: -21 / 3600, PC1_2: 0, PC2_1: 0, PC2_2: 21 / 3600, CDELT1: 1, CDELT2: 1 }, px = FFI.pixelOf(h, 37.5 - 42 / 3600 / Math.cos(48.7 * Math.PI / 180), 48.7 + 21 / 3600);
  must(Math.abs(px.x - 7) < 0.01 && Math.abs(px.y - 6) < 0.01, "全面画像の位置の計算");
  // 継続時間を短く取り違えて周期がずれたとき、両方を直せること（本当は周期4.0045日・3.2時間）
  { const t = [], f = []; for (let x = 0; x < 27; x += 10 / 1440) { const e = Math.round((x - 0.8) / 4.0045), q = Math.abs(x - 0.8 - 4.0045 * e) * 24; t.push(x); f.push(1 - (q < 1.6 ? 1e-3 : 0) + 2.2e-3 * rnd()); }
    const b0 = { period: 4.016, t0: 0.775, duration: 1.5 / 24 }, T = Float64Array.from(t), Fx = Float64Array.from(f), w = C.BLS.refineDuration(T, Fx, b0, [0.75, 1, 1.5, 2, 3, 4].map((d) => d / 24), C.BLS.vet(T, Fx, b0));
    must(w && Math.abs(w.best.period - 4.0045) < 0.004 && w.best.duration * 24 > 2.5, "継続時間と周期の決め直し"); }
  must(O.isEB("EA/DM") && O.isEB("HB") && !O.isEB("DSCT|GDOR|SXPHE") && !O.isEB("EP"), "食連星の型");
  must(O.parseTessEB("<p>This TESS ID is not in the catalog</p>").found === false && O.parseTessEB("In catalog? x Last modification date 1 False None").found === false &&
    O.parseTessEB("In catalog? x Last modification date 1 True 1545.826 0.0026 3.92518 0.0008 0.436 Feb. 26").P === 3.92518, "食連星カタログの読み取り");
  console.log("自己点検OK: 食連星の時刻のずれ・光の漏れ込みの照合・全面画像の測光・周期の決め直し");
}
async function check() {
  checkOffline();
  const p = new Pool("worker.js", 1, 1, 400e3);
  try {
    const url = "tess2018206045859-s0001-0000000388104525-0120-s_lc.fits", m = await p.run({ url }), P = m.summary.best.period;
    if (Math.abs(P - 2.4998) > 0.01 || !C.JUDGE.isStrong(m.summary.best, m.summary.vet)) throw new Error(`自己点検に失敗: 周期 ${P}`);
    console.log(`自己点検OK: WASP-119 b を周期 ${P.toFixed(4)} 日で検出（MES ${m.summary.vet.mes.toFixed(0)}）`);
  } finally { await p.close(); }
}
(process.argv.includes("--check") ? check() : main()).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
