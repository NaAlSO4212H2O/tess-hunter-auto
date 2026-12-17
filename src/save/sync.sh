#!/bin/bash
# 星さがしの結果（data/）を commit して main に push する。探索の途中（src/run.js から）と最後（hunt.yml）で使う。
#   bash src/save/sync.sh          … 途中の保存。うまくいかなければ、次の機会にまわす
#   bash src/save/sync.sh final    … 最後の保存。どうしても main に入らなければ、結果を別のブランチに残して失敗にする
# 彗星さがしやAIの精査が同じころに push しても、data/index.json などのJSONは src/save/merge-json.js が中身を見て合わせ、
# data/all/*.csv は両方の行を残す（.gitattributes）。拒まれたら取り込み直して、最大5回くり返す。
cd "$(dirname "$0")/../.." || exit 1
BRANCH=${GITHUB_REF_NAME:-main}
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git config merge.hunt-json.name "星さがしのJSONを中身で合わせる"
git config merge.hunt-json.driver "node src/save/merge-json.js %O %A %B %P"

git add data
if ! git diff --cached --quiet; then git commit -q -m "結果を更新" || exit 1; fi
for i in 1 2 3 4 5; do
  if git pull -q --rebase --autostash origin "$BRANCH"; then
    [ -z "$(git log FETCH_HEAD..HEAD --oneline)" ] && exit 0 # 送るものがない
    git push -q origin "HEAD:$BRANCH" && { echo "結果を保存しました（$i 回目）"; exit 0; }
  else
    echo "::warning::取り込みで合わせられないところがありました（$(git diff --name-only --diff-filter=U | tr '\n' ' ')）。やり直します"
    git rebase --abort 2>/dev/null
  fi
  sleep $((10 * i))
done
if [ "$1" = final ]; then
  # 結果を失わないよう、この実行の分を別のブランチに残す（あとで手で取り込める）
  KEEP="hunt-results/${GITHUB_RUN_ID:-$(date -u +%Y%m%d%H%M)}"
  git push -q origin "HEAD:refs/heads/$KEEP" && echo "::error::main に保存できなかったので、結果をブランチ $KEEP に残しました"
fi
echo "::warning::結果を main に保存できませんでした"
exit 1
