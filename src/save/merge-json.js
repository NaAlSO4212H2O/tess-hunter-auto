// git の merge driver。data/ の JSON（index.json・checked.json・state.json・cand/*.json）がほかの push とぶつかったとき、
// 中身を読んで3方向に合わせる。マージ記号は使わない。
//   node src/save/merge-json.js 共通の祖先 こちら 相手   … 結果は「こちら」のファイルに書く
// git pull --rebase では「こちら」= 取り込んだ origin/main 側、「相手」= この実行の結果。
// 両方が同じところを変えたときは、この実行の結果（相手）を優先する。片方だけが変えたところは、その変更を残す。
// 配列は、要素が候補（tic・epic を持つ）なら セクター+TIC ごとに合わせ、ほかは要素の足し引きとして合わせる。
const fs = require("fs");
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const keyOf = (x) => (isObj(x) && (x.tic !== undefined || x.epic !== undefined) ? `${x.sector}|${x.tic ?? ""}|${x.epic ?? ""}` : null);
const keyed = (...arrs) => arrs.every((a) => a === undefined || (Array.isArray(a) && a.every((x) => keyOf(x) !== null)));

function merge(o, a, b) {
  if (same(a, b)) return a;
  if (same(o, a)) return b; // こちらは変えていない
  if (same(o, b)) return a; // 相手は変えていない
  if (isObj(a) && isObj(b)) {
    const base = isObj(o) ? o : {}, out = {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const v = merge(base[k], a[k], b[k]); if (v !== undefined) out[k] = v; }
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const base = Array.isArray(o) ? o : [];
    if (keyed(base, a, b)) { // 候補の一覧：セクター+TICごと
      const mo = new Map(base.map((x) => [keyOf(x), x])), ma = new Map(a.map((x) => [keyOf(x), x])), mb = new Map(b.map((x) => [keyOf(x), x])), out = [];
      for (const k of new Set([...ma.keys(), ...mb.keys()])) { const v = merge(mo.get(k), ma.get(k), mb.get(k)); if (v !== undefined) out.push(v); }
      return out;
    }
    // そのほかの配列：相手の要素に、こちらが足した要素を加え、こちらが消した要素を除く
    const has = (arr, x) => arr.some((y) => same(x, y));
    const removedByA = base.filter((x) => !has(a, x)), addedByA = a.filter((x) => !has(base, x));
    return [...b.filter((x) => !has(removedByA, x)), ...addedByA.filter((x) => !has(b, x))];
  }
  return b; // 両方が違う値にした：この実行の結果を優先
}

function read(f, mayBeEmpty) {
  const t = fs.readFileSync(f, "utf8");
  if (!t.trim() && mayBeEmpty) return { v: undefined, t };
  return { v: JSON.parse(t), t };
}
module.exports = { merge };
if (require.main === module) {
  const [O, A, B] = process.argv.slice(2);
  try {
    let o; try { o = read(O, true).v; } catch { o = undefined; } // 両方で新しく作ったファイルは、祖先が空
    const a = read(A), b = read(B), out = merge(o, a.v, b.v);
    const sp = /^[[{]\r?\n/.test(b.t) ? 1 : undefined; // state.json は1字下げ、ほかは詰めて書く（今の書き方に合わせる）
    fs.writeFileSync(A, JSON.stringify(out, null, sp));
    console.error(`JSONを自動で合わせました: ${process.argv[5] || A}`);
  } catch (e) { console.error(`JSONを合わせられません（${process.argv[5] || A}）: ${e.message}`); process.exit(1); }
}
