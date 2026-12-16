// 候補の照合と文章づくり（拡張機能 SOHO Comet Hunter v1.7 の app.js から、画面に関係しない部分を取り出したもの）
let cands = [];
const CAMNAME = { c2: "LASCO C2", c3: "LASCO C3", ccor1: "GOES-19 CCOR-1", ccor2: "SOLAR-1 CCOR-2" };
const CCOR_OFF = { x: 84, y: 86 }; // CCOR-1 の配信画像（1204×1205）から切り出した左上の位置。報告用の位置は、切り出す前の画像に戻す
const pad = (n, w = 2) => String(n).padStart(w, "0");
const fmt = (x, d = 1) => (x == null || !isFinite(x) ? "—" : (+x).toFixed(d));
function utcStr(t) { const d = new Date(t); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; }
function ymd(t) { const d = new Date(t); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`; }
function parseName(n) {
  const m = /^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)_(?:(c[23])_(1024|512)|(ccor1)_1024by960)\.jpg$|^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)_(ccor2)_1024\.png$/.exec(n);
  if (m && m[14]) return { time: Date.UTC(+m[9], m[10] - 1, +m[11], +m[12], +m[13]), cam: m[14], size: 1024 }; // 元データから作った画像
  return m ? { time: Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]), cam: m[6] || m[8], size: +m[7] || 1024 } : null;
}
function mergeCands(cam, tracks, W, stars = []) {
  const sc = 1024 / W, added = [];
  const conv = (t) => t.pts.map((p) => ({ name: p.name, time: p.time, x: p.x * sc, y: p.y * sc, snr: p.snr, ...(p.n ? { n: p.n } : {}) })); // n: 元データ（2048×1920）での位置
  // 画像の時刻で比べる（v1.4。名前だと、画像の大きさを変えたときに同じ天体が二重に登録された）
  const shared = (c, pts) => pts.filter((p) => c.pts.some((q) => q.time === p.time && Math.hypot(q.x - p.x, q.y - p.y) < 4)).length;
  // v1.4: 画像が増えて恒星とわかったら、前に出した候補にも注意点を付ける（以前は「注意点なし」のまま残った）
  for (const t of stars) {
    const pts = conv(t);
    for (const c of cands) if (c.cam === cam && c.status === "new" && shared(c, pts) >= Math.max(3, c.pts.length / 2)) { c.info = t.info; c.path = null; c.updatedAt = Date.now(); }
  }
  for (const t of tracks) {
    const pts = conv(t), q = t.fit.quad;
    const path = q ? { t0: t.fit.t0, x0: q.x0 * sc, y0: q.y0 * sc, vx: q.vx * sc, vy: q.vy * sc, ax: q.ax * sc, ay: q.ay * sc } : null;
    const same = cands.find((c) => c.cam === cam && shared(c, pts) > 0);
    if (same) {
      if (pts.length >= same.pts.length) {
        // 注意点が消えて初めて「注意点なし」になったら、新しい候補と同じように通知する（v1.4）
        const cleared = same.status === "new" && !same.goodAt && same.info.flags.length && !t.info.flags.length;
        if (pts.length !== same.pts.length || t.info.flags.join() !== same.info.flags.join()) same.updatedAt = Date.now();
        same.pts = pts; same.info = t.info; same.path = path;
        if (cleared) { same.goodAt = Date.now(); added.push(same); }
      }
      continue;
    }
    const c = { id: `${cam}-${pts[0].name}-${Math.round(pts[0].x)}-${Math.round(pts[0].y)}`, cam, pts, info: t.info, path, status: "new", foundAt: Date.now() };
    if (!c.info.flags.length) c.goodAt = c.foundAt;
    cands.push(c); added.push(c);
  }
  // v1.2: 候補は自動では消さない（消すのは「候補を全部消す」ボタンだけ）
  return added;
}

function vetText(i) {
  return i.vet ? i.vet.label + (i.vet.snOnly ? "（S/Nだけで判定）" : "") + (i.vet.reasons.length ? `：${i.vet.reasons.join("、")}` : "") : "なし（v1.4以前の候補）";
}

const ST = { new: ["未確認", "st-new"], real: ["本物っぽい", "st-real"], fake: ["偽物", "st-fake"], reported: ["報告済み", "st-rep"] };
function dirText(c) {
  const a = Math.atan2(c.info.vy, c.info.vx) * 180 / Math.PI; // 画面の右が0°、下が90°
  const arrows = ["→", "↘", "↓", "↙", "←", "↖", "↑", "↗"];
  return arrows[((Math.round(a / 45) % 8) + 8) % 8] + (c.info.towardSun ? " 太陽へ" : " 外へ") + (c.info.accel ? "（加速）" : "");
}
function markText(c, k) {
  const m = c.info.vet && c.info.vet.marks && c.info.vet.marks[k];
  return m === "star" ? "［恒星らしい］" : m === "cosmic" ? "［宇宙線らしい］" : "";
}
const IMG = { ccor1: "1204x1205（NOAAの配信JPEG。北が上）", ccor2: "2048x1920（NOAAの元データ）" };
function reportText(c) {
  const o = c.cam === "ccor1" ? CCOR_OFF : { x: 0, y: 0 };
  const lines = c.pts.map((p) => { const d = new Date(p.time); return `${ymd(p.time)} ${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}: ${p.n ? `${Math.round(p.n[0])}, ${Math.round(p.n[1])}` : `${Math.round(p.x + o.x)}, ${Math.round(p.y + o.y)}`}`; });
  return [`カメラ: ${CAMNAME[c.cam]}　画像: ${IMG[c.cam] || "1024x1024"}　原点(0,0): 左上　時刻: UT`, ...lines].join("\n");
}

const RSUN_PX = { c2: 80.7, c3: 17.1, ccor1: 24.5, ccor2: 20 }; // 1024画像で太陽半径1つ分の画素数（目安）
function paDeg(ex, ny) { let a = Math.atan2(ex, ny) * 180 / Math.PI; return (a + 360) % 360; } // 北から東回り
function aiBlock(c, i) {
  const p0 = c.pts[0], pN = c.pts[c.pts.length - 1], inf = c.info;
  const rs = (p) => Math.hypot(p.x - 512, p.y - 512) / RSUN_PX[c.cam];
  const pa = (p) => paDeg(-(p.x - 512), -(p.y - 512));
  const ageH = (Date.now() - pN.time) / 3600e3;
  return [
    `### 候補${i + 1}: ${CAMNAME[c.cam]}（状態: ${ST[c.status][0]}）`,
    `- 期間: ${utcStr(p0.time)} 〜 ${utcStr(pN.time)} UT、検出 ${c.pts.length} 枚、最後の画像は ${fmt(ageH, 1)} 時間前`,
    `- 位置: 最初 (${Math.round(p0.x)}, ${Math.round(p0.y)}) → 最後 (${Math.round(pN.x)}, ${Math.round(pN.y)})［1024画像、左上が(0,0)、上が北・左が東］`,
    `- 太陽中心からの距離: ${fmt(rs(p0), 1)} → ${fmt(rs(pN), 1)} 太陽半径（目安）、位置角（北から東回り）: ${fmt(pa(p0), 0)}° → ${fmt(pa(pN), 0)}°`,
    `- 動き: 毎時 ${fmt(inf.speed, 1)} 画素（x ${fmt(inf.vx, 1)}, y ${fmt(inf.vy, 1)}）、動く向きの位置角 ${fmt(paDeg(-inf.vx, -inf.vy), 0)}°、太陽方向の速さ ${fmt(inf.vr, 1)}（負＝近づく）`,
    (inf.accel ? `- 太陽に向かって加速している（太陽の重力で説明できる範囲）。下の「ずれ」は加速を入れた当てはめからのずれ\n` : "") +
    `- ${inf.accel ? "当てはめ" : "直線"}からのずれ ${fmt(inf.rms, 2)} 画素、平均S/N ${fmt(inf.meanSnr, 1)}、明るさの山（差分画像の値）平均 ${fmt(inf.meanPeak, 0)}`,
    `- 周辺の検出の混み具合 ${fmt(inf.clutter, 2)}（${c.cam === "ccor2" ? "1.5" : "0.4"}超は遮光板の縁などの雑音が多い場所）`,
    `- 自動判定: ${vetText(inf)}`,
    `- 自動の注意点: ${inf.flags.length ? inf.flags.join("、") : "なし"}`,
    `- 各画像の位置（時刻UT: x, y, S/N）: ` + c.pts.map((p, k) => `${utcStr(p.time).slice(11)} ${Math.round(p.x)},${Math.round(p.y)} (${fmt(p.snr, 1)})${markText(c, k)}`).join(" / "),
  ].join("\n");
}
function aiPrompt(list) {
  const head = `あなたはSOHO/LASCOのコロナグラフ画像で彗星を探す経験豊富な彗星ハンター（Sungrazer Project参加者）です。
以下は、自作ツールが ${[...new Set(list.map((c) => CAMNAME[c.cam]))].join("・")} の画像（LASCOは12分ごと、CCOR-1とCCOR-2は15分ごと、1024×1024。CCOR-1は太陽を中心に切り出したもの。CCOR-2は元データを縮小し、黄道の北が上になるように回し、コロナの明るさを引いてばらつきをそろえたもので、太陽の北とは最大7°ずれる）から自動で見つけた「動く点」の候補です。
処理: 時間の離れた画像の中央値を背景として引く（動かない構造を消す背景と、恒星の動き［C3で毎時約2.7画素、C2で約12.6画素、CCOR-1で約3.6画素、CCOR-2で約3.2画素、左→右］に合わせてずらした背景の2通りを使い、差の小さいほうを採用）→ 周りの画素と重みつきで平均して（広がり約1画素）、明るい点を検出（S/Nはこの平均後の値）→ 6枚以上でまっすぐ一定の速さ、または太陽の重力で説明できる加速をしながら太陽へ向かって並ぶものを候補にした。「自動判定」は、恒星の混入・宇宙線らしい形・明るさの急変・検出の抜けた画像を機械的に調べた参考の格付け（有望・要確認・低・除外候補）で、誤りもありうる。
添付画像には、候補ごとに1行ずつ、上段に元画像の切り抜き、下段に差分画像（動くものだけ）を時刻順に並べ、右端に全体図（黄色＝通り道）を載せてある。黄色の丸が検出位置。大きく動く候補（48画素超）は、画像ごとに検出位置を中心にして切り抜いてある（動きは右端の全体図と下の位置の一覧で確認）。

それぞれの候補について、次を判断してください。
1. 判定: 「彗星の可能性が高い」「彗星かもしれない（要確認）」「恒星」「惑星」「宇宙線・画像の傷の偶然の並び」「遮光板・支柱・コロナの構造」「判断できない」のどれか（確信度 高/中/低）
2. 根拠: 見た目（点状かぼんやりした広がりか、尾があるか）、動きの向きと速さ（太陽に近づくか、クロイツ群など既知の太陽接近彗星群の典型的な動きと合うか）、恒星（左→右に水平）や惑星（明るく水平、回折の光芒）との違い、直線性
3. Sungrazerに報告する価値があるか。ある場合、事前に確認すべきこと（Sungrazerの最近の報告 https://sungrazer.nrl.navy.mil/reports で重複がないか、惑星の通過一覧 https://sungrazer.nrl.navy.mil/transits に載っていないか、元画像で5枚以上はっきり見えるか）
可能ならウェブ検索で、その日時に視野を通過した既知の彗星や惑星がないかも確かめてください。最後に、有望な順に並べてください。

候補数: ${list.length}
`;
  return head + "\n" + list.map(aiBlock).join("\n\n");
}


module.exports = { CAMNAME, CCOR_OFF, parseName, utcStr, ymd, fmt, dirText, mergeCands, reportText, aiPrompt, get: () => cands, set: (v) => { cands = v; } };
