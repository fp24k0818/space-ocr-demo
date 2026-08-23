# space ocr 納品書デモ / Delivery-Note Demo

**A one-photo-to-spreadsheet demo for the space ocr `POST /ocr/fields` API.**
It takes a single photo of a Japanese delivery note, extracts the fields, and then catches misreads in three separate layers: field declarations on the API side, arithmetic checks written as pure functions, and a match against purchase-order data. Line items that clear all three layers are appended to a "登録" sheet; the rest go to a "要確認" sheet with the reason attached.
Built on Cloudflare Workers + Hono + TypeScript, with no `nodejs_compat` flag. Because the verification layer touches neither `fetch` nor `env`, saved API responses replay the entire decision path without spending a scan.

以降は日本語です。

---

## このデモがすること

納品書の写真を1枚選ぶと、抽出 → 検算 → 発注データとの突合 → Google Sheets 登録まで通ります。
全チェックを通過した明細行は「登録」タブへ自動登録し、引っかかった行は理由付きで「要確認」タブに分離します。

処理の流れ:

1. **送信** — ブラウザで画像をデコードし、長辺4000pxまで縮小して JPEG に再エンコードしてから送る（`public/app.js`）
2. **抽出** — `POST /ocr/fields` に画像と FieldSpec（32項目）を渡し、値・座標・review状態を受け取る
3. **検算** — 行ごとに「数量×単価＝金額」、伝票で「明細合計＝税抜小計」を確かめる
4. **突合** — 発注番号＋商品コードをキーに、Google Sheets の発注マスタと数量・単価を照合する
5. **登録** — 通った行は「登録」タブへ、引っかかった行は理由付きで「要確認」タブへ書き込む
6. **確認画面** — 明細の行単位で、登録可 / 要確認 / 対象外 の判定結果を画像の上に重ねて表示する

OCR を業務に入れるときの障壁は「精度が保証できないこと」ではなく、**誤読に気づく仕組みを自前で作る工数が読めないこと**です。
このデモは、その仕組みをどこまで API 側の宣言に寄せられて、どこからアプリ側で持つ必要があるのかの境界を、実際に API を叩いて引いています。
実測で分かった事実は [`docs/space-ocr-findings-day1.md`](docs/space-ocr-findings-day1.md) に、一次資料（本物の応答JSON）は [`fixtures/`](fixtures/) と [`samples/`](samples/) にそのまま置いてあります。

## デモ動画

写真を読み取ってから、確認画面・明細表を経て Google Sheets に登録されるまでの流れです。

![デモ: 写真を読み取り → 確認画面（3色の枠）→ 明細表 → Google Sheets に登録](docs/demo.gif)

GIF は README 用に縮小したものです。原寸・フル画質は [`docs/demo.mp4`](docs/demo.mp4)（約33秒・音声なし）をご覧ください。
待ち時間は早送りしています（実際の応答は 36.6秒）。

## 誤読を三層で捕まえる

このデモの主題です。**層ごとに捕まえられるものが違う**ので、3つとも要ります。

| 層 | どこで効くか | 捕まえるもの | 実装 |
|---|---|---|---|
| ① 宣言 | API 側（FieldSpec） | **宣言に反した値** | `src/fields.ts` |
| ② 検算 | アプリ側（純関数） | **紙面の中で辻褄が合わない値** | `src/verify/arith.ts` |
| ③ 突合 | 業務データ（発注マスタ） | **読めているが業務上ちがう値** | `src/verify/match.ts` |

### ① 宣言（API 側）

`type` / `pattern` / `required` / `min` / `max` / `label` / `review` を渡し、違反を API 側に検出させます（`src/fields.ts`）。

| 宣言 | 使いどころ |
|---|---|
| `pattern: "^DN-\\d{5}$"` / `"^PO-\\d{4}$"` | 納品書番号・発注番号。突合キーの誤読を突合の手前で捕まえる |
| `required: true` | 必ず印字される項目だけ（`slip_no` / `order_no` / `total`）。付けないフィールドの欠落は API 側に痕跡が残らない |
| `type: "integer"` + `min: 1` / `max: 9999` | 数量。桁移りを範囲で弾く |
| `type: "date"` | 発行日。`令和8年8月17日` → `2026-08-17` に解決される（実測: `fixtures/resp-p1-digital.json`） |
| `label: "小計"` / `"消費税"` / `"合計"` | 紙面のラベルの隣を読ませる。外れると値は返るが `notes` に `label_unresolved` が出る |
| `review: "off"` | 自由記述の品名。合計や番号のフラグが埋もれるのを防ぐ |

### ② 検算（アプリ側・純関数）

- 行: **数量 × 単価 ＝ 金額**
- 伝票: **明細合計 ＝ 税抜小計**（明細合計は印字された金額の単純和）
- 消費税は表示のみで判定に使わない。税計算まで踏み込むとデモの焦点がぼけるため

### ③ 突合（業務データ）

**発注番号＋商品コード**をキーに発注マスタ（Sheets の「発注データ」タブ）と照合し、数量差異・単価差異・発注に無い商品コード・未納品を検出します。
キーは NFKC 正規化＋空白除去してから比較します（`src/util/text.ts` の `normKey`）。

### なぜ層を分けたか — 1層だけでは③が捕まらない

`fixtures/resp-photo-p2.json`（印刷した納品書を撮影した写真・3000×4000）が、その実例です。

**API から見ると、この応答は完全に正常です。**

| 見たもの | 値 |
|---|---|
| declared / returned / boxed / verified | 32 / 32 / 32 / 32 |
| flagged / notes | 0件 / 0件 |
| 明細合計 vs 印字小計 | 88,754 ＝ 88,754（差 0円） |

①も②も何も上げません。それでも③は2行を分離しました（発注 `PO-2042` と照合。出典: `fixtures/resp-photo-p2.json` と `fixtures/orders-master.tsv`）。

| 行 | 商品コード | 納品書の印字 | 発注マスタ | 検出 |
|---|---|---|---|---|
| 1 | ITM-101 | 数量 10 × 3,480 ＝ 34,800 | 数量 12 × 3,480 | **数量差異** |
| 4 | ITM-125 | 数量 30 × 380 ＝ 11,400 | 数量 30 × 400 | **単価差異** |

どちらの行も「数量×単価＝金額」は1円も狂っていません。紙面の中では完璧に辻褄が合っているので、②では原理的に捕まりません。
**「読めているかどうか」と「業務上正しいかどうか」は別の問いだ**、というのがこの設計の出発点です。

## 検算の3状態と、その行き先

| 状態 | 判定 | 行き先 |
|---|---|---|
| **登録可** | 検算が許容内・突合も通り・ブロック要因なし | 「登録」タブへ自動登録 |
| **要確認** | 検算の差が2円以上／突合の不一致／解釈できない値 | 「要確認」タブへ理由付きで分離 |
| **対象外** | 「一式」のように書類として正しい慣用表記 | 行内検算をスキップ。要確認にも登録にも上げない |

判定に使っている定数:

| 項目 | 決め | 理由 |
|---|---|---|
| 行の検算 | 数量×単価と印字金額を整数で比較（丸めなし） | 数量・単価とも整数で返るため |
| 伝票の検算 | **明細合計＝税抜小計**に限定 | 税計算には踏み込まない |
| 検算の許容差 | **±1円は許容、2円以上は不一致**（`TOLERANCE_YEN`） | 丸め由来の1円と誤読を分ける。ゼロ許容は過検知だらけになる |
| 突合の許容差 | **0（完全一致）** | 発注との差は丸め誤差ではなく業務上の差異。1円でも許容すると単価改定を見逃す |

伝票の小計が合わない・取れない・発注番号が信頼できないときは、どの行が原因か特定できません。
そのため全行を要確認に送り、登録は0行にします（人が紙を前にしてやる判断と同じ形）。

### 「対象外」を2つの集合に分けた理由

「一式」のような慣用表記の行は、数量が数値にならないので**行内検算はできません**。
しかし**その行の金額は、紙面の小計にちゃんと含まれています**。

ここを1つの「対象外」で済ませて合計からも外すと、**一式入り・小計印字ありの伝票がつねに小計不一致（誤NG）になります**。
実際にそうなったため、`src/verify/index.ts` では集合を2つに分けています。

| 集合 | 中身 | 効果 |
|---|---|---|
| `excluded` | 慣用表記（`normalized.error: conventional_token`）の行 | **行内検算をスキップ**。登録にも要確認にも上げない |
| `sumExcluded` | 値引き行・送料行（`rowKind` が `discount` / `shipping`） | **明細合計の積み上げから除外**する |

慣用表記の行は `excluded` にだけ入り、`sumExcluded` には入りません。だから金額は合計に算入されます。
なお `rowKind` を決める `classifyRow`（`src/verify/policy.ts`）は、値引き・送料を含む実データがまだ無いため**現時点ではスタブ**（常に `normal`）です。
分岐を書いても空振りするだけで検証できないので、**変更点を1関数に閉じた状態**にしてあります。

一式の行で金額そのものが読めていない場合は、合計が出せないので伝票検算は判定不能となり、安全側（要確認）に倒れます。

## `verified` を判定に単独で使わない

`verified` からは `normalized.error` の**種別**が分かりません。
「一式」（書類として正しい慣用表記＝対象外）も `not_numeric`（誤読の疑い＝要確認）も、`verified` の上では同じ「フラグあり」にしか見えないためです。
そこで判定は `normalized.error` と `review.reasons` を主軸に組み、検算・突合の純関数は `verified` を1箇所も参照していません
（出典: `docs/space-ocr-findings-day1.md` の D3）。

結果として、エンジン v82 で `verified` の意味が **「文字照合」から「review の判定」へ変わったとき、判定ロジックは1行も変えずに通過しました**。
変更が必要だったのは、画面に出る「verified 件数」の説明とソースコードのコメントだけです（出典: 同 7-4）。

実物で見るとこうなります。

| fixture | 状態 | 意味 |
|---|---|---|
| `resp-conventional-token.json` の `items[0].qty` | `verified: false` / `normalized.error: conventional_token` | フラグは立つが**対象外**（要確認ではない） |
| `resp-control.json` | 宣言違反7件が立っているのに `verified: true`（v81以前の応答） | 同じ `verified: true` でも意味が版で違う |

## 確認画面

判定結果を画像に重ねて表示します（`src/overlay.ts`）。決めたことは4つです。

- **枠は明細の行単位**（`cells["items[N]"]` の box）。行全体の座標が API から返るので、セル枠を合成する必要がない
- **枠が示すのは「値の位置」ではなく「判定結果」**（登録可 / 要確認 / 対象外）。3状態は行の `state` ではなく、`verify` が register / review のどちらに入れたかで決める（伝票レベルが NG だと `state: "ok"` の行も要確認に回るため）
- **座標系は `data.image` が唯一の基準**。box は 0〜1000 の正規化値なので `boxToPx` でピクセルに直す。`data.image` を欠く応答では枠を一切描かない
- **座標の取れないセルは推定で描かない**。画像には出さず、表に「座標なし」と印を出すだけにする

## 技術構成

| 層 | 選択 |
|---|---|
| ランタイム | Cloudflare Workers（TypeScript / Hono） |
| UI | 素の HTML + JS（ビルドなし・Workers の assets で配信） |
| データ | Google Sheets API v4（発注データの読み取り・登録先） |
| 認証（Google） | サービスアカウントの JWT を Web Crypto API で自前署名 |

`nodejs_compat` は使っていません。JWT 署名に必要なのは `crypto.subtle` / `TextEncoder` / `btoa` / `atob` だけで、すべて Workers 標準にあります。
公開サンプルに不要な互換フラグを持ち込まない、という判断です。

### ディレクトリ構成

```
src/
├─ index.ts            Hono のルーティング（HTTP境界のみ。業務ロジックは置かない）
├─ config.ts           Env → 型付き設定
├─ types.ts            space ocr の応答型（実物の応答から起こしたもの）
├─ fields.ts           FieldSpec の宣言（①宣言の層）
├─ overlay.ts          確認画面の判定枠を組む（純関数）
├─ ocr/client.ts       /ocr/fields クライアント（timeout・再送・エラー封筒）
├─ ocr/extract.ts      応答 → 明細行（値＋座標＋review状態）への組み直し
├─ verify/arith.ts     検算（②）
├─ verify/match.ts     発注データとの突合（③）
├─ verify/policy.ts    API が立てたフラグを業務層で降ろす判断／未知エラーの安全側処理
├─ verify/index.ts     上記を束ねて判定を組む（純関数）
├─ util/text.ts        突合キーの正規化・座標変換
└─ sheets/             JWT署名・values.get / values.append・行への写像
```

```
public/     確認画面（ビルドなしの HTML / CSS / JS）
scripts/    replay・シート整備・認証確認（tsx で実行）
fixtures/   本物の応答JSON／ダミー納品書の画像／発注マスタ
samples/    API 挙動の記録（エラー例・クイックスタート再現）
docs/       実測ログとレビュー文書
setup/      Google Sheets の準備手順
tools/      ダミー納品書の生成HTML など
```

## 純関数とリプレイ

`src/verify/` 配下と `src/overlay.ts` は、`fetch` も `env` も `crypto` も触りません。
入力は「保存済みの応答 JSON」と「発注データの配列」だけです。

そのおかげで、**API を1回も叩かずに判定ロジックの全経路を検証できます**。

- `npm run replay` — 保存済み応答を読み、検算・突合・確認画面のデータを端末に出す
- `POST /api/replay` — 同じことを HTTP 経由で行う。**Sheets には書き込まず、登録される予定の行を返す**

どちらも **space ocr のスキャンを消費しません**（発注マスタの読み取りだけは行います。突合の相手がいないと全行が不一致になり、検算の検証にならないため）。

space ocr の API を叩く（＝1スキャン課金される）のは `POST /api/ocr` だけです。
`callOcrFields` の呼び出し箇所を1つに絞ってあるので、課金経路はコードの構造から追えます。
自動リトライは入れていません（タイムアウト時の再送が二重課金の原因になるため。失敗したら画面から押し直す運用）。

## セットアップ

### 1. 依存をインストール

```bash
npm install
```

### 2. シークレットを置く

`.dev.vars.example` をコピーして `.dev.vars` を作り、値を入れます（`.dev.vars` は `.gitignore` 済み）。

```
SPACE_OCR_API_KEY=spocr_...
GOOGLE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}
GOOGLE_SHEET_ID=...
```

本番は `wrangler secret put <名前>` で個別に投入します。ソースコードには書きません。

### 3. スプレッドシートを用意する

空のスプレッドシートを1つ作り、サービスアカウントに編集者権限で共有してから、タブ・見出し・発注マスタの投入を自動で行います。

```bash
npm run probe:auth                    # 先に認証だけ確認（client_email が表示される）
npm run setup:sheet -- '<シートのURL>' # 3タブ作成・見出し投入・発注マスタ投入・IDの設定
```

**なぜ「空のシートを1つ人が作る」必要があるのか**: サービスアカウントには Google が Drive の保存容量を割り当てていない（`storageQuota.limit = "0"`）ため、プログラムから新規ファイルを作成できません（403）。
既存ファイルへの書き込みは制限にかからないので、**「作る」は人、「整える」はプログラム**という分担にしています。詳細は [`setup/セットアップ手順.md`](setup/セットアップ手順.md)。

### 疎通確認

```bash
curl -s 'http://localhost:8787/api/health?sheets=1'
```

`{"ok":true,"sheets":{"ok":true,"auth":"ok",...,"orderLines":14}}` が返れば、JWT署名・共有設定・タブ名の3つが検証できています。
失敗したときは応答の `step`（`auth` / `sheet_id` / `sheet_access`）が原因を示します（3つをまとめて1つのエラーにすると切り分けられなくなるため、段階を分けて報告しています）。

### 実行

```bash
npm run dev
```

http://localhost:8787 を開いて納品書の画像を選び、「読み取って登録する」を押します。**OCR の応答に20〜40秒かかります**（実測は下記）。

先に API を叩かずに後半だけ試すなら、保存済み応答を使えます。

```bash
npm run replay -- fixtures/resp-p1-digital.json --orders fixtures/orders-master.tsv
npm run replay -- fixtures/resp-control.json    --orders fixtures/orders-master.tsv
```

### デプロイ時の注意

`wrangler.jsonc` は `"preview_urls": false` にしてあります（プレビューURLを発行しない）。
公開URLを社外に出す場合は、Cloudflare Access などでアクセス制限を掛ける前提です。

## コマンド一覧

| コマンド | 用途 | APIを叩くか |
|---|---|---|
| `npm run dev` | ローカルで起動（http://localhost:8787） | — |
| `npm run typecheck` | 型チェック（`src/` と `scripts/` を別設定で検査） | 叩かない |
| `npm run types` | Workers の型定義を生成（wrangler） | 叩かない |
| `npm run replay -- <応答JSON>` | 保存済み応答で検算・突合だけを検証 | **叩かない**（スキャン消費なし） |
| `npm run probe:auth` | Google 認証だけを確認（`client_email` を表示） | Google のみ |
| `npm run setup:sheet -- <URL>` | シートの3タブ・見出し・発注マスタを整備 | Google のみ |
| `npm run dump -- <タブ名>` | シートの内容を端末に出す（`登録` / `要確認` / `発注データ`） | Google のみ |
| `npm run clear` | 「登録」「要確認」のデータ行を消す（見出しと発注データは残す） | Google のみ |
| `npm run deploy` | Cloudflare へデプロイ | — |
| `npm run tail` | 本番のログを追う | — |

## エンドポイント

| メソッド | パス | 用途 |
|---|---|---|
| `GET` | `/api/health` | 稼働確認。`?sheets=1` で Sheets 疎通も確認 |
| `POST` | `/api/ocr` | 画像を受けて OCR → 検算 → 突合 → Sheets 登録。**ここが唯一の課金経路（1リクエスト = 1スキャン）** |
| `POST` | `/api/replay` | 保存済み応答を受けて検算・突合だけ実行。**Sheets には書き込まず、登録予定の行を返す** |
| `GET` | `/api/headers` | シートの見出し行（初期セットアップ用） |

## 実測値

### 応答時間

出典は [`docs/space-ocr-findings-day1.md` の §8](docs/space-ocr-findings-day1.md)（散っていた実測を1か所に転記したもの）。

**「スクリプト直送」は保存済み画像の base64 をそのまま送る経路、「ブラウザ UI」は `public/app.js` が canvas で JPEG 再エンコードしてから送る経路です。同じ画像でも経路が違えば送信バイト列は同一とは言えないため、経路をまたぐ行は同一条件の比較として扱えません。**

| 日付 | 入力 | 宣言 | 送信経路 | 応答時間 | エンジン |
|---|---|---|---|---|---|
| 2026-08-18 | 公開サンプル（URL 指定） | 2〜4項目 | curl | 4s / 13s / 14s / 15s（n=4・うち1本は 400 応答の可能性あり） | 記録なし |
| 2026-08-18 | デジタル画像 P1（2479×3508） | 32項目 | スクリプト直送 | 27.0秒 | 記録なし |
| 2026-08-19 | デジタル画像 P1（同上） | 32項目 | ブラウザ UI | 24,188 ms | 記録なし |
| 2026-08-20 | 写真 P1（3000×4000） | 32項目 | ブラウザ UI | 38,629 ms | 記録なし |
| 2026-08-20 | 写真 P2（3000×4000） | 32項目 | ブラウザ UI | 25,466 ms | 記録なし |
| 2026-08-21 | 生成画像（1240×1754） | 16項目 | スクリプト直送 | 9秒 | v83 |
| 2026-08-21 | 写真 P1・EXIFなし（4000×3000） | 32項目 | スクリプト直送 | 31秒 | v83 |
| 2026-08-24 | 公開サンプル（URL 指定） | 4項目 | curl | 8.3秒 | v87 |

- 32項目を宣言したケースのレンジは **24.2〜38.6秒**（n=5・経路混在）
- 入力・宣言数・エンジン版数が揃っていないため、**「項目数に比例して伸びる」といった因果は切り分けられていません**。上の表はあくまで実測の並びです
- 公式ドキュメント「画像サイズと応答時間」の公称は p50 7.2秒 / p90 10.5秒（SLA ではないと明記されています）
- この幅を踏まえ、サーバー側の待機上限は120秒（`OCR_TIMEOUT_MS`）、ブラウザ側は150秒にしてあります。ブラウザを短くすると、サーバーが登録を終えているのに画面だけが先に諦めます

### 読み取りの品質（`ocr_confidence`）

以下は `fixtures/resp-p1-digital.json` の**32セルからの集計**です（A4・300dpi・2479×3508 のダミー納品書）。

| 指標 | 値 |
|---|---|
| 最小 | 0.8119 |
| 平均 | 0.9640 |
| 最大 | 0.9913 |

写真（印刷して撮影した画像）では最小値が下がりますが、平均はほぼ変わりません。

| fixture | 集計セル数 | 最小 | 平均 | 最大 |
|---|---|---|---|---|
| `resp-photo-p1.json` | 32 | 0.6408 | 0.9682 | 0.9936 |
| `resp-photo-p2.json` | 32 | 0.6756 | 0.9675 | 0.9915 |

### 和暦の解釈

`values` が `令和8年8月17日`、`normalized.value` が `2026-08-17`（`type: "date"` を宣言）。
出典: `fixtures/resp-p1-digital.json` / `fixtures/resp-photo-p2.json`。

## fixtures と samples

`fixtures/` に入っているのは **API の応答そのもの**です。`status` / `data` / `message` は無改変で、取得条件のメモとして `_note`、一部に `_timings` を足してあるだけです。
（`samples/` のうちエラー例やクイックスタート再現は、HTTP ステータスや課金の有無も残す必要があるため、応答本体を `response` の下に置いて `_http_status` / `_billing` などを併記した形にしています。）

| ファイル | 何の応答か | declared/returned/boxed/verified | flagged |
|---|---|---|---|
| `resp-p1-digital.json` | デジタル画像 P1（2479×3508） | 32 / 32 / 32 / 32 | 0件 |
| `resp-photo-p1.json` | 印刷して撮影（3000×4000・EXIFあり） | 32 / 32 / 32 / 32 | 0件 |
| `resp-photo-p2.json` | 同上・発注との差異あり | 32 / 32 / 32 / 32 | 0件 |
| `resp-photo-p1-noexif.json` | EXIF を消した横向き写真（4000×3000） | 32 / 32 / 30 / 30 | 2件（`nobox`） |
| `resp-conventional-token.json` | 数量に「一式」を含む表（1240×1754） | 16 / 16 / 16 / 15 | 1件（`type_mismatch`） |
| `resp-control.json` | 対照実験。宣言に反する値を意図的に含む伝票（別宣言・9項目） | 9 / 8 / 8 / 8 | 7件（`pattern_mismatch` 1 / `missing` 1 / `out_of_range` 5） |

ダミー納品書の画像（`fixtures/note_p1_digital.jpg` ほか）と発注マスタ（`fixtures/orders-master.tsv`）も同じ場所にあります。

## 既知の制約

### ① ブラウザがデコードできない画像形式は送信前にエラーになる

`public/app.js` は、選ばれたファイルを `createImageBitmap(file, { imageOrientation: "from-image" })` でデコードし、canvas に描いてから JPEG（品質 0.85 → 0.75 → 0.65）に再エンコードして送ります。
**EXIF の向きを確実に適用するため**にこの経路を通しているので、ブラウザ側でデコードできない形式は API に届く前に失敗します。
例えば iPhone の HEIC は Chrome ではデコードできません。iPhone の設定で「互換性優先（JPEG）」にして撮るか、JPEG に変換してから選んでください。

### ② EXIF の向き情報が無い横倒しの写真は、回転されずに読まれる

値は正しく返りますが、**座標の取れないセルが出ます**。

`fixtures/resp-photo-p1-noexif.json`（Orientation を削除した横向き写真・4000×3000）では、boxed が 30/32 に下がり、`items[3].code` と `items[3].qty` の2件に `nobox` が立ちました。
確認画面はこの2セルに枠を描かず、表に「座標なし」と出します（推定で描かない）。
同じ応答では `label` 宣言5件が `label_unresolved` になっています（因果は切り分けていません）。

### ③ 応答時間には実測の幅がある

上記のとおり32項目宣言で 24.2〜38.6秒の幅があります。UI は待ち時間を段階表示しますが、体感で20〜40秒はかかる前提で見てください。

## ライセンス / 注意

- ダミー納品書のデータは架空です（社名・住所・登録番号・発注データすべて実在しません）
- `.dev.vars` / サービスアカウント鍵はコミットしていません。シークレットは Cloudflare の Secrets に置く前提です
- `wrangler.jsonc` の `vars` には非秘密の設定値だけを置いています（スプレッドシートIDは推測不能な識別子なのでシークレット扱い）
