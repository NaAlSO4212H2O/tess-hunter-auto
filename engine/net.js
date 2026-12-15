// 観測ファイルの取り寄せ（v2.1）
// MASTのダウンロード用アドレスは、毎回、公開の保管庫（Amazon S3 の stpubdata）へ転送しているだけなので、はじめから保管庫に直接つなぐ。
// つながらないときは、これまでどおりMAST経由で取り寄せる
(function (root) {
  const DL = "https://mast.stsci.edu/api/v0.1/Download/file?uri=";
  const HOST = "https://stpubdata.s3.us-east-1.amazonaws.com/tess/public/tid/";
  function urls(nameOrUrl) {
    const m = /(tess\d+-s(\d{4})-(\d{4})(\d{4})(\d{4})(\d{4})-\d{4}-[a-z]_(?:lc|tp)\.fits)/.exec(nameOrUrl);
    if (!m) return [nameOrUrl];
    return [`${HOST}s${m[2]}/${m[3]}/${m[4]}/${m[5]}/${m[6]}/${m[1]}`, DL + encodeURIComponent("mast:TESS/product/" + m[1])];
  }
  const bad = (buf) => buf.byteLength < 5760 || buf.byteLength % 2880 !== 0; // FITSは必ず2880バイトの倍数。途中で切れたファイルを解析しない
  // 保管庫 → MAST の順に試す。失敗したら最後のエラーを投げる（net: 通信の失敗で、あとでやり直す価値がある）
  async function getFile(nameOrUrl, ms, onBytes) {
    let last;
    for (const u of urls(nameOrUrl)) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(ms) });
        if (!res.ok) { const e = new Error(`ダウンロードに失敗（HTTP ${res.status}）`); e.net = res.status >= 500 || res.status === 429; throw e; }
        const buf = await res.arrayBuffer();
        if (onBytes) onBytes(buf.byteLength);
        if (bad(buf)) { const e = new Error("ダウンロードに失敗（途中で切れたファイル）"); e.net = true; throw e; }
        return buf;
      } catch (e) {
        if (e.net === undefined) { const x = new Error(`ダウンロードに失敗（${e.message || e}）`); x.net = true; last = x; } else last = e;
      }
    }
    throw last;
  }
  // ファイルの一部だけを取り寄せる（[開始, 終了) のバイト位置）
  async function getRange(name, a, b, ms, onBytes) {
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(urls(name)[0], { headers: { Range: `bytes=${a}-${b - 1}` }, signal: AbortSignal.timeout(ms) });
        if (res.status !== 206) { if (res.body) res.body.cancel(); throw new Error(`HTTP ${res.status}`); }
        const buf = await res.arrayBuffer();
        if (onBytes) onBytes(buf.byteLength);
        const total = +(/\/(\d+)/.exec(res.headers.get("content-range") || "") || [])[1];
        if (buf.byteLength !== Math.min(b, total || b) - a) throw new Error("長さが違う");
        return { buf, total };
      } catch (e) { if (i >= 1) throw e; await new Promise((r) => setTimeout(r, 2000)); }
    }
  }
  // ピクセルデータ（数十MB）のうち、rows で指定した時刻の行だけを取り寄せて、残りが空のファイルを組み立てる。
  // rows: [[最初の行, 最後の行+1], …]、nRows: 行の総数（光度曲線と同じはず。違えば使わない）
  async function getTpfRows(name, rows, nRows, FITS, ms, onBytes) {
    const HEAD = 60480, h = await getRange(name, 0, HEAD, ms, onBytes), bytes = new Uint8Array(h.buf);
    const p = FITS.parseHeader(bytes, 0), t = FITS.parseHeader(bytes, p.dataStart), c = t.cards;
    if (!(h.total > 0) || c.XTENSION !== "BINTABLE" || c.NAXIS2 !== nRows || t.dataStart >= HEAD) throw new Error("ピクセルデータの形が想定と違う");
    const len = c.NAXIS1, tail = t.dataStart + Math.ceil(len * nRows / 2880) * 2880;
    const want = rows.reduce((s, r) => s + r[1] - r[0], 0);
    if (want > 0.7 * nRows) return null; // ほとんど全部なら、まとめて取り寄せるほうが速い
    const out = new Uint8Array(h.total), mask = new Uint8Array(nRows);
    out.set(bytes);
    const jobs = [...rows.map(([a, b]) => { mask.fill(1, a, b); return [t.dataStart + a * len, t.dataStart + b * len]; }), [tail, h.total]];
    let i = 0;
    const lane = async () => { while (i < jobs.length) { const [a, b] = jobs[i++]; out.set(new Uint8Array((await getRange(name, a, b, ms, onBytes)).buf), a); } };
    await Promise.all([lane(), lane(), lane(), lane()]);
    return { buf: out.buffer, mask };
  }
  const api = { urls, getFile, getRange, getTpfRows };
  if (typeof module !== "undefined") module.exports = api;
  else root.NET = api;
})(typeof self !== "undefined" ? self : this);
