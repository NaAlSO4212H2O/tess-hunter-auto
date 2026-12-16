# 星さがし（全自動）

2つの探索をGitHub Actionsで自動で動かします。結果は公開ページで見られます。

- **惑星さがし（TESS）**：6時間おきに、1回最大5時間（`index.html`）
- **彗星さがし（SOHO・GOES-19）**：30分おき（`comet.html`）

## 彗星さがし（SOHO・GOES-19）
SOHO衛星のLASCO画像と、GOES-19衛星のCCOR-1画像（NOAA、15分ごと）から動く点を探します。計算は、Chrome拡張 SOHO Comet Hunter v1.7 と同じプログラムです（`src/comet/`）。

- 使うカメラは `comet.config.json` で選ぶ（`true` でオン。今は C3・C2・CCOR-1 がオン）
- CCOR-1の位置は、NOAAの配信JPEG（1204×1205、北が上）での画素。報告フォームが元データ（2048×1920）の位置を求めるときは、元データの画像で測り直す
- 注意点のない新しい候補が見つかると、Issue を作って知らせる（GitHubの通知設定に応じて、メールやアプリに届く）
- 注意点のない候補は、毎朝AIが画像と数値を見て精査し、結果を `data/comet/ai/` に書く
- **報告は自動ではしない。** 元画像と Sungrazer の「最近の報告」を確かめ、自分で報告する
- SOHOの決まり（接続は15分に1回まで、一覧にある画像だけ取る）を守っている。拡張機能の見張りモードは、同時に使わなければ接続の重複を避けられる
- 画像の公開が遅れることや、GitHubの混雑で実行が遅れることがある。急ぎの発見競争には、拡張機能の見張りモードのほうが向く
- 保存先：`data/comet/cands.json`（候補）、`data/comet/img/`（注意点のない候補の画像）

## 惑星さがし（TESS）

NASAのTESS衛星の公開データ（2分間隔の光度曲線）をGitHub Actionsで毎日自動で調べ、惑星が星の前を横切ったような減光を探します。判定の計算は、Chrome拡張 TESS Planet Hunter v2.1 と同じプログラム（`engine/`）です。

**ここにあるのは候補です。惑星と確かめられたものではありません。** 多くは食連星・近くの別の星の混入・雑音の可能性があります。

## 使い始めるとき
1. このリポジトリを公開（Public）にする
2. Settings → Actions → General → Workflow permissions を「Read and write permissions」にする
3. Settings → Pages → Branch を `main`・`/ (root)` にする（候補を見るページができる）
4. Actions →「星さがし」→ Run workflow で1回目を動かす。あとは日本時間の3・9・15・21時37分ごろに自動で動く（遅れることがある）。「彗星さがし」は30分おきに動く

## 何をしているか
1. 新しいセクターから順に、すべての星の減光と変光を探す。途中で終わっても、次の日に続きから進む
2. 注意点のない信号だけを、Gaia・VSX・SIMBADに照会する
3. 残ったものを「詳しく確認」（全セクター・差分画像・Kepler・近くの星）にかけ、別の星の減光などを除く
4. それでも★候補のものを（要確認は除く）、AIの精査待ち（`data/ai/queue/`）に入れる。毎朝AIが調べ、結果を `data/ai/result/` に書く
5. 結果を `data/` に保存する。新しいセクターが公開されると、自動で対象になる

## 保存されるもの
| 場所 | 中身 |
|---|---|
| `data/index.json` | 候補の一覧（ページ用） |
| `data/cand/sXXXX.json` | 詳しく確認で残ったものの、すべての数値 |
| `data/all/sXXXX.csv` | はっきりした信号の一覧（要確認・既知・食連星・変光星など） |
| `data/checked.json` | 詳しく確認した信号。別のセクターで出ても、やり直さない |
| `data/state.json` | 進み具合と、実行の記録 |
| `data/reports.json` | 毎朝のAI精査の報告（`report.html` に表示） |

「変光星（VSX未照会）」は、まだ登録の有無を調べていないものです。VSXに負担をかけないよう、1回の実行で100件まで、変化の大きいものから照会します。

## 変えられること
- 動かす時間：Run workflow の画面で分を指定（300まで）。毎日の分は `.github/workflows/hunt.yml` の `'300'`
- 止める：Actions →「星さがし」または「彗星さがし」→ 右上の「…」→ Disable workflow

データ: SOHO/LASCO（ESA・NASA）、GOES-19/CCOR-1（NOAA）、MAST（STScI）/ TESS SPOC、NASA Exoplanet Archive、ExoFOP、Gaia（ESA）、AAVSO VSX、SIMBAD（CDS）
