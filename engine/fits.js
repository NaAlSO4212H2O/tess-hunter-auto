// 最小限の FITS 読み込み（TESS 光度曲線ファイル・ピクセルデータ用）
// 光度曲線: 先頭HDU（ヘッダのみ）と、BINTABLE 拡張 "LIGHTCURVE" を読む。
// ピクセルデータ: BINTABLE 拡張 "PIXELS" の画像列と、IMAGE 拡張 "APERTURE"（WCS つき）を読む。
(function (root) {
  const BLOCK = 2880;

  function parseHeader(bytes, start) {
    const cards = {};
    const order = [];
    let pos = start;
    const dec = new TextDecoder("ascii");
    while (pos + 80 <= bytes.length) {
      const card = dec.decode(bytes.subarray(pos, pos + 80));
      pos += 80;
      const key = card.slice(0, 8).trim();
      if (key === "END") break;
      if (card[8] !== "=" ) continue;
      let raw = card.slice(10);
      let val;
      const t = raw.trimStart();
      if (t.startsWith("'")) {
        // 文字列値（'' はエスケープされた ' ）
        let s = "", i = 1;
        while (i < t.length) {
          if (t[i] === "'") {
            if (t[i + 1] === "'") { s += "'"; i += 2; continue; }
            break;
          }
          s += t[i++];
        }
        val = s.trimEnd();
      } else {
        const v = t.split("/")[0].trim();
        if (v === "T") val = true;
        else if (v === "F") val = false;
        else if (v !== "" && !isNaN(Number(v.replace("D", "E")))) val = Number(v.replace("D", "E"));
        else val = v;
      }
      cards[key] = val;
      order.push(key);
    }
    const headerEnd = Math.ceil((pos - start) / BLOCK) * BLOCK + start;
    return { cards, order, dataStart: headerEnd };
  }

  function dataSize(h) {
    const naxis = h.NAXIS || 0;
    if (naxis === 0) return 0;
    let n = 1;
    for (let i = 1; i <= naxis; i++) n *= h["NAXIS" + i];
    const pcount = h.PCOUNT || 0, gcount = h.GCOUNT || 1;
    return (Math.abs(h.BITPIX) / 8) * gcount * (pcount + n);
  }

  const TSIZE = { L: 1, B: 1, I: 2, J: 4, K: 8, A: 1, E: 4, D: 8, C: 8, M: 16, P: 8, Q: 16 };

  function parseTform(tf) {
    const m = /^(\d*)([LXBIJKAEDCMPQ])/.exec(tf.trim());
    if (!m) throw new Error("未対応のTFORM: " + tf);
    const rep = m[1] === "" ? 1 : parseInt(m[1], 10);
    const code = m[2];
    const size = code === "X" ? Math.ceil(rep / 8) : rep * TSIZE[code];
    return { rep, code, size };
  }

  function readTable(buf, bytes, hdr, dataStart, wanted) {
    const h = hdr.cards;
    const rowLen = h.NAXIS1, nRows = h.NAXIS2, nf = h.TFIELDS;
    const cols = [];
    let off = 0;
    for (let i = 1; i <= nf; i++) {
      const f = parseTform(h["TFORM" + i]);
      cols.push({ name: (h["TTYPE" + i] || "").trim(), off, ...f });
      off += f.size;
    }
    const dv = new DataView(buf, bytes.byteOffset);
    const out = {};
    for (const name of wanted) {
      const c = cols.find((c) => c.name === name);
      if (!c) continue;
      const arr = new Float64Array(nRows);
      for (let r = 0; r < nRows; r++) {
        const p = dataStart + r * rowLen + c.off;
        switch (c.code) {
          case "D": arr[r] = dv.getFloat64(p, false); break;
          case "E": arr[r] = dv.getFloat32(p, false); break;
          case "J": arr[r] = dv.getInt32(p, false); break;
          case "I": arr[r] = dv.getInt16(p, false); break;
          case "K": arr[r] = Number(dv.getBigInt64(p, false)); break;
          case "B": arr[r] = dv.getUint8(p); break;
          default: arr[r] = NaN;
        }
      }
      out[name] = arr;
    }
    return out;
  }

  // ArrayBuffer -> { primary: {...}, lc: {TIME, PDCSAP_FLUX, ...} }
  function readTessLightCurve(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    let pos = 0;
    let primary = null;
    while (pos < bytes.length) {
      const hdr = parseHeader(bytes, pos);
      if (!primary) primary = hdr.cards;
      const h = hdr.cards;
      if (h.XTENSION === "BINTABLE") {
        const lc = readTable(arrayBuffer, bytes, hdr, hdr.dataStart,
          ["TIME", "PDCSAP_FLUX", "PDCSAP_FLUX_ERR", "SAP_FLUX", "QUALITY", "MOM_CENTR1", "MOM_CENTR2"]);
        return { primary, lcHeader: h, lc };
      }
      const size = dataSize(h);
      const next = hdr.dataStart + Math.ceil(size / BLOCK) * BLOCK;
      if (next <= pos) break;
      pos = next;
    }
    throw new Error("光度曲線のテーブルが見つかりませんでした");
  }

  // ピクセルデータ（Target Pixel File）を読む：各時刻の小さな画像（FLUX）と、APERTURE 拡張の WCS
  // 戻り値: { primary, time, quality, flux（Float32Array: 時刻×画素、x が速く変わる）, nx, ny, apHeader, aperture }
  function readTessTpf(arrayBuffer, mask) { // mask: 取り寄せた行だけ1（v2.1）
    const bytes = new Uint8Array(arrayBuffer);
    const dv = new DataView(arrayBuffer, bytes.byteOffset);
    let pos = 0, primary = null, pix = null, apHeader = null, aperture = null;
    while (pos < bytes.length) {
      const hdr = parseHeader(bytes, pos);
      const h = hdr.cards;
      if (!primary) primary = h;
      if (h.XTENSION === "BINTABLE" && !pix) {
        const rowLen = h.NAXIS1, nRows = h.NAXIS2, nf = h.TFIELDS;
        const cols = [];
        let off = 0;
        for (let i = 1; i <= nf; i++) {
          const f = parseTform(h["TFORM" + i]);
          cols.push({ name: (h["TTYPE" + i] || "").trim(), off, dim: h["TDIM" + i], ...f });
          off += f.size;
        }
        const col = (n) => cols.find((c) => c.name === n);
        const cT = col("TIME"), cQ = col("QUALITY"), cF = col("FLUX");
        if (!cT || !cF) throw new Error("ピクセルデータに TIME/FLUX がありません");
        const m = /\(\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(String(cF.dim || ""));
        const nx = m ? +m[1] : Math.round(Math.sqrt(cF.rep)), ny = m ? +m[2] : cF.rep / nx;
        const time = new Float64Array(nRows), quality = new Int32Array(nRows);
        const flux = new Float32Array(nRows * cF.rep);
        for (let r = 0; r < nRows; r++) {
          if (mask && !mask[r]) { time[r] = NaN; continue; }
          const base = hdr.dataStart + r * rowLen;
          time[r] = dv.getFloat64(base + cT.off, false);
          quality[r] = cQ ? dv.getInt32(base + cQ.off, false) : 0;
          for (let k = 0; k < cF.rep; k++) flux[r * cF.rep + k] = dv.getFloat32(base + cF.off + 4 * k, false);
        }
        pix = { time, quality, flux, nx, ny };
      } else if (pix && h.XTENSION === "IMAGE" && !apHeader) {
        apHeader = h;
        const n = (h.NAXIS1 || 0) * (h.NAXIS2 || 0);
        aperture = new Int32Array(n);
        if (h.BITPIX === 32) for (let k = 0; k < n; k++) aperture[k] = dv.getInt32(hdr.dataStart + 4 * k, false);
        break;
      }
      const size = dataSize(h);
      const next = hdr.dataStart + Math.ceil(size / BLOCK) * BLOCK;
      if (next <= pos) break;
      pos = next;
    }
    if (!pix) throw new Error("ピクセルデータのテーブルが見つかりませんでした");
    return { primary, ...pix, apHeader, aperture };
  }

  const api = { readTessLightCurve, readTessTpf, parseHeader };
  if (typeof module !== "undefined") module.exports = api;
  else root.FITS = api;
})(typeof self !== "undefined" ? self : this);
