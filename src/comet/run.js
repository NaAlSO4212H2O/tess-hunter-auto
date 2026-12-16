// SOHO/LASCO、GOES-19/CCOR-1、SOLAR-1/CCOR-2 の新しい画像を取り寄せ、動く点（彗星の候補）を探して data/comet/ に保存する。報告は自動ではしない
const fs = require("fs"), path = require("path"), sharp = require("sharp");
const Core = require("./core.js"), C = require("./cands.js"), Fits = require("./ccorfits.js");
const ROOT = path.join(__dirname, "..", ".."), DATA = process.env.COMET_DATA || path.join(ROOT, "data", "comet"), CACHE = process.env.COMET_CACHE || path.join(ROOT, ".cache", "comet");
const BASE = "https://soho.nascom.nasa.gov/data/REPROCESSING/Completed", CCOR = "https://services.swpc.noaa.gov/products/ccor1/jpegs", CCOR2 = "https://services.swpc.noaa.gov/products/ccor2/fits/", H = 3600e3, SIZE = 1024;
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "comet.config.json"), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { if (e.code === "ENOENT") return d; throw e; } };
const writeJ = (f, x) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + ".tmp", JSON.stringify(x, (k, v) => (typeof v === "number" && !Number.isInteger(v) ? +v.toFixed(3) : v))); fs.renameSync(f + ".tmp", f); };

// CCOR-1（NOAA）は、約1か月分の画像の一覧が1つのファイルになっている
async function listingCcor() {
  const res = await fetch(CCOR + ".json", { signal: AbortSignal.timeout(60000) }); if (!res.ok) throw new Error(`一覧の取得に失敗（ccor1、HTTP ${res.status}）`);
  return (await res.json()).map((x) => path.basename(x.url)).map((name) => ({ name, url: `${CCOR}/${name}`, ...C.parseName(name) })).filter((x) => x.time);
}
// CCOR-2は元データ（FITS、1枚約9MB）を取り、小さな画像に直して残す。配信JPEGには暗い彗星が写らないため
async function listingCcor2() {
  const res = await fetch(CCOR2, { signal: AbortSignal.timeout(60000) }); if (!res.ok) throw new Error(`一覧の取得に失敗（ccor2、HTTP ${res.status}）`);
  const files = new Map(); // 同じ時刻の作り直しがあれば、あとのものを使う
  for (const [, file, d, t] of (await res.text()).matchAll(/href="(CCOR2_1A_(\d{8})T(\d{4})\d\d_[^"\/]*\.fits)"/g)) { const name = `${d}_${t}_ccor2_1024.png`; files.set(name, { name, url: CCOR2 + file, ...C.parseName(name) }); }
  return [...files.values()];
}
async function listing(cam, day) {
  const url = `${BASE}/${day.slice(0, 4)}/${cam}/${day}/`, res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`一覧の取得に失敗（${cam} ${day}、HTTP ${res.status}）`);
  const names = new Set([...(await res.text()).matchAll(/(\d{8}_\d{4}_c[23]_1024\.jpg)/g)].map((m) => m[1]));
  return [...names].map((name) => ({ name, url: url + name, ...C.parseName(name) }));
}
// SOHOの決まり（接続は15分に1回まで、一覧にある画像だけ）を守って、新しい画像だけを取る
async function fetchNew(cams, hours, now, site) {
  const stamp = path.join(CACHE, site === "soho" ? "last.json" : `last-${site}.json`), last = readJ(stamp, { at: 0 }).at;
  if (now - last < 15 * 60e3) { console.log("前回の接続から15分たっていないので、取得はしません"); return 0; }
  fs.mkdirSync(CACHE, { recursive: true }); writeJ(stamp, { at: now });
  let n = 0, bad = 0;
  for (const cam of cams) {
    const from = now - hours[cam] * H, days = [...new Set([C.ymd(from), C.ymd((from + now) / 2), C.ymd(now)])].sort();
    let list = []; if (cam === "ccor1") list = await listingCcor(); else if (cam === "ccor2") list = await listingCcor2(); else for (const d of days) list = list.concat(await listing(cam, d));
    for (const x of list.filter((x) => x.time >= from && !fs.existsSync(path.join(CACHE, x.name))).sort((a, b) => a.time - b.time)) {
      try {
        const res = await fetch(x.url, { signal: AbortSignal.timeout(120000) }); if (!res.ok) throw new Error("HTTP " + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        if (cam === "ccor2") {
          const r = Fits.render(buf, x.time), f = path.join(CACHE, x.name);
          writeJ(f + ".json", { map: r.map.map((v) => Math.round(v * 1e7)) }); // 画素の位置を元データに戻すための係数（1e7倍の整数）
          await sharp(r.data, { raw: { width: SIZE, height: SIZE, channels: 1 } }).png().toFile(f); n++; continue;
        }
        const m = await sharp(buf, { failOn: "error" }).stats().then(() => sharp(buf).metadata());
        if (cam === "ccor1" ? m.width !== 1204 || m.height !== 1205 : m.width !== SIZE || m.height !== SIZE) throw new Error("大きさが違う");
        fs.writeFileSync(path.join(CACHE, x.name), cam === "ccor1" ? await sharp(buf).extract({ left: C.CCOR_OFF.x, top: C.CCOR_OFF.y, width: SIZE, height: SIZE }).jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toBuffer() : buf); n++;
      } catch (e) { console.warn("画像を飛ばします", x.name, e.message); if (++bad >= 5) return n; } // 障害のときに何度も問い合わせない
      await sleep(300);
    }
  }
  return n;
}
async function gray(name) {
  const { data, info } = await sharp(path.join(CACHE, name)).toColourspace("srgb").removeAlpha().raw().toBuffer({ resolveWithObject: true }), ch = info.channels;
  const g = new Uint8Array(SIZE * SIZE); for (let i = 0, j = 0; i < g.length; i++, j += ch) g[i] = ch >= 3 ? (data[j] + data[j + 1] + data[j + 2]) / 3 : data[j];
  return g;
}

// 候補の切り抜き（上: 元画像、下: 差分）を時刻順に最大10枚並べ、右に全体図を付けた画像
async function strip(c, use, frames, times, cam) {
  const N = 10, S = 64, Z = 2, B = S * Z, step = (c.pts.length - 1) / Math.max(1, N - 1);
  const pts = [...new Map(Array.from({ length: N }, (_, k) => c.pts[Math.round(k * step)]).map((p) => [p.name, p])).values()].filter((p) => use.includes(p.name));
  const parts = [], svg = [], FULL = 2 * B + 4, W = pts.length * (B + 4) + FULL, HH = 2 * B + 24;
  for (let k = 0; k < pts.length; k++) {
    const p = pts[k], i = use.indexOf(p.name), x0 = Math.round(p.x - S / 2), y0 = Math.round(p.y - S / 2);
    const dif = Core.residual(frames, times, i, SIZE, SIZE, { camera: cam, scale: 1, compact: true, region: { x0, y0, x1: x0 + S, y1: y0 + S } }), raw = new Float32Array(S * S).fill(NaN);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { const X = x0 + x, Y = y0 + y; if (X >= 0 && Y >= 0 && X < SIZE && Y < SIZE) raw[y * S + x] = frames[i][Y * SIZE + X]; }
    const ok = (a) => Array.from(a).filter(Number.isFinite).sort((a, b) => a - b), r = ok(raw), lo = r[Math.floor(r.length * 0.01)], hi = Math.max(lo + 1, r[Math.floor(r.length * 0.995)]);
    const d = ok(dif.map(Math.abs)), m = Math.max(4, d[d.length >> 1] * 8), px = (a, f) => Buffer.from(Uint8Array.from(a, (v) => (Number.isFinite(v) ? Math.max(0, Math.min(255, f(v))) : 0)));
    for (const [row, b] of [[0, px(raw, (v) => (v - lo) / (hi - lo) * 255)], [1, px(dif, (v) => 128 + v / m * 127)]])
      parts.push({ input: await sharp(b, { raw: { width: S, height: S, channels: 1 } }).resize(B, B, { kernel: "nearest" }).png().toBuffer(), left: k * (B + 4), top: 20 + row * (B + 4) });
    const cx = k * (B + 4) + (p.x - x0 + 0.5) * Z, cy = (p.y - y0 + 0.5) * Z;
    for (const row of [0, 1]) svg.push(`<circle cx="${cx}" cy="${20 + row * (B + 4) + cy}" r="13" fill="none" stroke="#ffd54a" stroke-width="1.5"/>`);
    svg.push(`<text x="${k * (B + 4) + 4}" y="15" fill="#c8d0ee" font-family="sans-serif" font-size="13">${C.utcStr(p.time).slice(11)}</text>`);
  }
  const mid = c.pts[c.pts.length >> 1], left = W - FULL, z = FULL / SIZE;
  parts.push({ input: await sharp(path.join(CACHE, mid.name)).resize(FULL, FULL).png().toBuffer(), left, top: 20 });
  svg.push(`<polyline points="${c.pts.map((p) => `${left + p.x * z},${20 + p.y * z}`).join(" ")}" fill="none" stroke="#ffd54a" stroke-width="2"/><circle cx="${left + mid.x * z}" cy="${20 + mid.y * z}" r="14" fill="none" stroke="#ffd54a"/>`);
  parts.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${HH}">${svg.join("")}</svg>`), left: 0, top: 0 });
  return sharp({ create: { width: W, height: HH, channels: 3, background: "#0b0f20" } }).composite(parts).webp({ quality: 82 }).toBuffer();
}

async function main() {
  const now = +(process.env.COMET_NOW || Date.now()), status = readJ(path.join(DATA, "status.json"), { lastOk: 0 });
  const cams = ["c3", "c2", "ccor1", "ccor2"].filter((c) => cfg[c]); if (!cams.length) throw new Error("comet.config.json でカメラがすべてオフになっています");
  // 実行が止まっていた時間があれば、そのぶんさかのぼる（最大24時間）
  const gap = status.lastOk ? (now - status.lastOk) / H : 0, hours = { c3: cfg.hoursC3, c2: cfg.hoursC2, ccor1: cfg.hoursCcor1, ccor2: cfg.hoursCcor2 };
  for (const c of cams) if (gap > hours[c] - 3) hours[c] = Math.min(24, Math.max(hours[c], gap + 3));
  let got = 0; const errs = []; // 取得先のどれかが落ちていても、ほかの画像は調べる。失敗は最後にエラーとして残す
  if (!process.env.COMET_OFFLINE) for (const [site, list] of [["soho", cams.filter((c) => !c.startsWith("ccor"))], ...cams.filter((c) => c.startsWith("ccor")).map((c) => [c, [c]])])
    if (list.length) try { got += await fetchNew(list, hours, now, site); } catch (e) { console.warn(site, e.message); errs.push(`${site}: ${e.message}`); }
  C.set(readJ(path.join(DATA, "cands.json"), []));
  const before = JSON.stringify(C.get().filter((c) => !c.info.flags.length).map((c) => [c.id, c.pts.length])), fresh = []; let nFr = 0;
  for (const cam of cams) {
    const all = (fs.existsSync(CACHE) ? fs.readdirSync(CACHE) : []).map((name) => ({ name, ...C.parseName(name) })).filter((x) => x.cam === cam && x.time >= now - hours[cam] * H && x.time <= now).sort((a, b) => a.time - b.time);
    nFr += all.length; if (all.length < 7) { console.log(`${cam}: 画像が${all.length}枚しかないので解析しません`); continue; }
    const use = all.map((x) => x.name), times = all.map((x) => x.time), frames = []; for (const n of use) frames.push(await gray(n));
    const t = Date.now(), r = Core.analyze(frames, times, SIZE, SIZE, { camera: cam, scale: 1, k: cfg.k });
    const maps = cam === "ccor2" ? use.map((n) => readJ(path.join(CACHE, n + ".json"), null)) : [];
    const native = (p) => (maps[p.f] ? { n: Fits.toNative(maps[p.f].map.map((v) => v / 1e7), p.x, p.y) } : {});
    // CCOR-2: 元データの同じ画素（半径1.5画素）に、4枚以上かつ半分以上で居続けるものは、動く天体ではなく画素の傷
    if (maps.length) for (const t of r.tracks) {
      const q = t.pts.map((p) => native(p).n).filter(Boolean), stuck = Math.max(0, ...q.map((a) => q.filter((b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1.5).length));
      if (stuck >= 4 && stuck >= 0.5 * t.pts.length) { t.info.flags.push(`カメラの同じ画素に居続ける（${t.pts.length}枚中${stuck}枚）：画素の傷の可能性`); t.info.score *= 0.2; }
    }
    const pack = (x) => ({ info: x.info, fit: x.fit, pts: x.pts.map((p) => ({ name: use[p.f], time: times[p.f], x: p.x, y: p.y, snr: p.snr, ...native(p) })) });
    const added = C.mergeCands(cam, r.tracks.map(pack), SIZE, r.stars.map(pack)); fresh.push(...added);
    console.log(`${cam}: ${use.length}枚を${((Date.now() - t) / 1000).toFixed(0)}秒で解析。並び ${r.tracks.length}、新しい候補 ${added.length}（注意点なし ${added.filter((c) => !c.info.flags.length).length}）`);
    // 注意点のない候補は、見て確かめるための画像とAI精査用の文章を残す
    for (const c of C.get().filter((c) => c.cam === cam && !c.info.flags.length && c.imgN !== c.pts.length)) {
      if (!c.pts.some((p) => use.includes(p.name))) continue;
      const f = path.join(DATA, "img", c.id + ".webp"); fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, await strip(c, use, frames, times, cam)); c.imgN = c.pts.length; c.ai = C.aiPrompt([c]);
    }
  }
  // 注意点のない候補はずっと残す。注意点のあるものは14日で消す
  C.set(C.get().filter((c) => !c.info.flags.length || c.foundAt > now - 14 * 24 * H));
  // お知らせする候補。CCOR-2は短い偽物が多いので、cfg.notifyCcor2 枚以上続いたときに1回だけ知らせる（told: 知らせた時刻）
  const need = cfg.notifyCcor2 || 6, good = fresh.filter((c) => !c.info.flags.length && c.cam !== "ccor2")
    .concat(C.get().filter((c) => c.cam === "ccor2" && !c.info.flags.length && !c.told && c.pts.length >= need && c.pts[c.pts.length - 1].time > now - 12 * H));
  if (process.env.ISSUE_FILE) for (const c of good) if (c.cam === "ccor2") c.told = now;
  // 保存するのは、注意点のない候補が変わったときか、前回から約3時間たったとき（注意点ありの細かな変化で、保存の履歴が増え続けないように）
  const key = (l) => JSON.stringify(l.filter((c) => !c.info.flags.length).map((c) => [c.id, c.pts.length]));
  if (good.length || key(C.get()) !== before || !(now - status.lastOk < 2.7 * H)) {
    writeJ(path.join(DATA, "cands.json"), C.get());
    writeJ(path.join(DATA, "status.json"), { lastOk: now, images: nFr, cams, total: C.get().length });
  }
  for (const f of fs.existsSync(CACHE) ? fs.readdirSync(CACHE) : []) { const p = C.parseName(f); if (p && p.time < now - 26 * H) for (const g of [f, f + ".json"]) fs.rmSync(path.join(CACHE, g), { force: true }); }
  if (good.length && process.env.ISSUE_FILE) {
    const page = process.env.PAGE_URL ? `\n\n[画像つきの一覧](${process.env.PAGE_URL})` : "";
    fs.writeFileSync(process.env.ISSUE_FILE, `自動で見つけた、注意点のない動く点です。**彗星と確かめられたものではありません。** 元画像で確かめ、[最近の報告](https://sungrazer.nrl.navy.mil/reports)に同じものがないか見てから、自分で報告してください。\n\n` +
      good.map((c) => `### ${C.CAMNAME[c.cam]} ${C.utcStr(c.pts[0].time)} UT から ${c.pts.length}枚\n毎時 ${C.fmt(c.info.speed)} 画素、${C.dirText(c)}、自動判定: ${c.info.vet ? c.info.vet.label : "—"}\n\n\`\`\`\n${C.reportText(c)}\n\`\`\``).join("\n\n") + page);
  }
  const txt = `新しい画像 ${got} 枚、解析に使った画像 ${nFr} 枚、新しい候補 ${fresh.length} 件（注意点なし ${fresh.filter((c) => !c.info.flags.length).length} 件）、お知らせ ${good.length} 件`;
  if (errs.length) process.exitCode = 1;
  console.log(txt); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, txt + "\n");
}
main().catch((e) => { console.error(e); process.exit(1); });
