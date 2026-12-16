// 候補の「出どころ」の確認：同じCCDの列に並んだ明るい食連星の光が漏れていないか、TESSの食連星カタログに載っていないか
// 例：HD 156925（S53）の1.030日の減光は TX Her、HD 193910（S81）の2.003日の減光は MY Cyg の食が、同じ列の上で漏れたものだった。
// 星どうしは0.2〜1.5°も離れているので、差分画像や近くの星の照会では見つからない
const zlib = require("zlib");
const RADIUS = 3;      // 度。CCDの列の向きは12°あるが、遠いほど無関係な星が増える
const MAX_MAG = 12;    // 漏れる光は元の星の約1000分の1なので、暗い食連星では減光を作れない
const COL_TOL = 3;     // 画素。実例はどちらも1画素差
const CUT = "https://mast.stsci.edu/tesscut/api/v0.1/astrocut";

const isEB = (type) => String(type || "").split(/[|+/\s]+/).some((x) => /^(E|EA|EB|EW|EC|ED|ESD|HB):?$/.test(x.trim()));
// 候補の周期が、食連星の周期か、その半分（主食と副食が同じくらい深いとき）と合うか。1セクターで決めた周期の誤差を見込む
function periodMatch(P, Peb, D) {
  const tol = Math.max(0.001, 0.3 * D / 25);
  return [0.5, 1].find((k) => P > 0 && Peb > 0 && Math.abs(P / (k * Peb) - 1) < tol) || null;
}
// zipの中の最初のファイル（TESSCutの応答）
function unzipFirst(buf) {
  const e = buf.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (e < 0) throw new Error("TESSCutの応答がzipではない");
  const c = buf.readUInt32LE(e + 16), method = buf.readUInt16LE(c + 10), size = buf.readUInt32LE(c + 20), h = buf.readUInt32LE(c + 42);
  const a = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28), x = buf.subarray(a, a + size);
  return method === 8 ? zlib.inflateRawSync(x) : x;
}
function parseCut(fits, FITS) {
  const bytes = new Uint8Array(fits), p = FITS.parseHeader(bytes, 0), c = FITS.parseHeader(bytes, p.dataStart).cards;
  const out = { camera: p.cards.CAMERA, ccd: p.cards.CCD, col: c["1CRV4P"], row: c["2CRV4P"] };
  if (![out.camera, out.ccd, out.col, out.row].every(Number.isFinite)) throw new Error("CCDの位置が読めない");
  return out;
}
// ある位置が、そのセクターでCCDのどの画素に写ったか
async function ccdPos(ra, dec, sector, { fetchT, sleep, FITS }) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetchT(`${CUT}?ra=${ra}&dec=${dec}&x=1&y=1&units=px&sector=${sector}`, 90000);
      if (!res.ok) throw new Error("TESSCut HTTP " + res.status);
      return parseCut(unzipFirst(Buffer.from(await res.arrayBuffer())), FITS);
    } catch (e) { if (i >= 3) throw e; await sleep(4000 * (i + 1)); }
  }
}
// near: 3°以内の明るい変光星（VSX）。周期の合う食連星だけ、CCDの列を調べる
async function columnCheck(r, near, pos) {
  const hits = near.filter((x) => isEB(x.type) && x.r > 60).map((x) => ({ ...x, k: periodMatch(r.best.period, x.P, r.best.duration) })).filter((x) => x.k);
  if (!hits.length) return { found: false, n: near.length };
  const me = await pos(r.ra, r.dec, r.sector);
  for (const x of hits) {
    let p; try { p = await pos(x.ra, x.dec, r.sector); } catch (e) { if (/HTTP 4\d\d/.test(e.message)) continue; throw e; }
    if (p.camera === me.camera && p.ccd === me.ccd && Math.abs(p.col - me.col) <= COL_TOL)
      return { found: true, name: x.name, type: x.type, P: x.P, k: x.k, sepDeg: x.r / 3600, dCol: Math.abs(p.col - me.col), dRow: Math.abs(p.row - me.row) };
  }
  return { found: false, n: near.length, offColumn: hits.map((x) => x.name) };
}
const columnFlag = (c) => c && c.found ? `同じCCD列の食連星と周期が一致（${c.name}、${c.P}日${c.k === 0.5 ? "の半分" : ""}、${c.sepDeg.toFixed(2)}°・列の差${c.dCol}画素）：別の星の光の漏れ込み` : null;

// TESS食連星カタログ（Villanova）のページ。形が変わって読めないときは「失敗」にし、「なし」とは扱わない
function parseTessEB(html) {
  const t = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  if (/not in the catalog|No associated EB entries found/i.test(t)) return { found: false };
  const m = /In catalog\?.*?Last modification date\s+(.*)/i.exec(t);
  if (!m) throw new Error("食連星カタログのページの形が違う");
  const row = /\bTrue\s+\S+\s+\S+\s+([\d.]+)/.exec(m[1]); // 並び: 番号・カタログにあるか・食の時刻・その誤差・周期
  if (row) return { found: true, P: +row[1] };
  if (/^\d+\s+False\b/.test(m[1])) return { found: false }; // 調べたが食連星とはされなかった信号
  throw new Error("食連星カタログの表が読めない");
}
async function tessEB(tic, { fetchT }) {
  const res = await fetchT("https://tessebs.villanova.edu/" + String(tic).padStart(10, "0"), 60000);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return parseTessEB(await res.text());
}
module.exports = { RADIUS, MAX_MAG, COL_TOL, isEB, periodMatch, unzipFirst, parseCut, ccdPos, columnCheck, columnFlag, parseTessEB, tessEB };
