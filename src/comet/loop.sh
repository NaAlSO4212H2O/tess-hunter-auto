#!/bin/bash
# 彗星さがしを30分おきに TIMES 回くり返す。1回ごとに結果を保存し、注意点のない新しい候補をIssueで知らせる。
# GitHubの定時起動が動かないことがあるので、1回の起動で長く見張るためのもの
case "$TIMES" in [1-6]) ;; *) TIMES=6 ;; esac
EVERY=${EVERY:-1800}
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
save() {
  git add data
  if ! git diff --cached --quiet; then git commit -q -m "彗星さがしの結果を更新" || return 1; fi
  for i in 1 2 3; do
    git pull -q --rebase && { [ -z "$(git log origin/main..HEAD --oneline)" ] || git push -q; } && return 0
    git rebase --abort 2>/dev/null; sleep 10
  done
  return 1
}
bad=0
for n in $(seq 1 "$TIMES"); do
  start=$(date +%s); ok=1
  echo "── $n/$TIMES 回目 $(date -u '+%H:%M') UT"
  rm -f "$ISSUE_FILE"
  timeout 1500 node src/comet/run.js || { ok=0; echo "::warning::$n 回目の探索でエラー"; }
  save || { ok=0; echo "::warning::$n 回目の結果を保存できませんでした"; }
  if [ -f "$ISSUE_FILE" ]; then
    gh issue create --title "彗星の候補（$(date -u '+%Y-%m-%d %H:%M') UT）" --body-file "$ISSUE_FILE" || { ok=0; echo "::warning::お知らせを作れませんでした"; }
  fi
  [ $ok = 1 ] || bad=$((bad + 1))
  if [ "$n" -lt "$TIMES" ]; then left=$((EVERY - $(date +%s) + start)); [ $left -gt 0 ] && sleep $left; fi
done
[ $bad -eq 0 ] || echo "エラーのあった回: $bad / $TIMES"
[ $((2 * bad)) -lt "$TIMES" ] || [ $bad -eq 0 ] # 半分以上が失敗したときだけ、全体を失敗にする
