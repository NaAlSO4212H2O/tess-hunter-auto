// 星のダウンロードと解析を、画面とは別のスレッドで行う
// v2.1: 1つのスレッドで複数の星を受け持つ（ある星を待っている間に、届いた別の星を解析する）
importScripts("net.js", "fits.js", "bls.js");

self.onmessage = async (e) => {
  const { id, url } = e.data;
  try {
    const buf = await NET.getFile(url, 120000);
    const lc = FITS.readTessLightCurve(buf);
    const L = lc.lc;
    const a = BLS.analyze(L.TIME, L.PDCSAP_FLUX, L.QUALITY, {
      centroid: L.MOM_CENTR1 && L.MOM_CENTR2 ? [L.MOM_CENTR1, L.MOM_CENTR2] : null,
    });
    const p = lc.primary, h = lc.lcHeader;
    const slimBest = (b) => ({ period: b.period, t0: b.t0, duration: b.duration, depth: b.depth, sde: b.sde });
    const summary = {
      tmag: p.TESSMAG, teff: p.TEFF, rStar: typeof p.RADIUS === "number" ? p.RADIUS : null,
      logg: p.LOGG, crowd: h.CROWDSAP, ra: p.RA_OBJ, dec: p.DEC_OBJ,
      variab: (({ pg, ...rest }) => rest)(a.variab),
      best: slimBest(a.bls.best), vet: a.vet, sigIdx: 0,
      signals: a.signals.map((s, i) => ({ idx: i, best: slimBest(s.best), vet: s.vet })), // 1つの星から見つかった信号（最大3つ）
    };
    const data = {
      binned: { t: a.binned.t, f: a.binned.f, trend: a.binned.trend },
      sigs: a.signals.map((s) => ({ flat: { t: s.flat.t, f: s.flat.f }, bls: { freqs: s.freqs, power: s.power } })),
      pg: a.variab.pg,
    };
    self.postMessage({ id, ok: true, summary, data, bytes: buf.byteLength });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
