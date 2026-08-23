# space ocr デモ — Day 1 実測ログ

作成: 2026-08-18

**この文書は、ドキュメントだけを読んで組んだ当初の設計より優先する。** 以下は実際にAPIを叩いて得た事実であり、当初の設計と矛盾したらこちらを採る。

---

## 0. 進捗

当初計画した Day 1 の順序（1. `.gitignore` を最初にコミット → 2. サンプル画像で `/ocr/fields` を叩いて応答を保存 → 3. `cells` / `review` / `normalized` を見てから設計を確定 → 4. 伝票を作って印刷・撮影 → 5. 1枚を通す）のうち **2〜3番を実施中**。伝票の作成・撮影（4番）には未着手。

叩いたコール（すべて `https://space-ocr.com/samples/two-receipts.jpg`、保存先は `samples/`）:

| # | 宣言 | 保存 | 得たもの |
|---|---|---|---|
| 0 | `store_name`(型なし) / `total`(number) | `error-missing-type.json` | `type` 必須が判明 |
| 1 | `store_name`(string) / `total`(number) | `first-response.json` | 基本形・パス表記・`rows[]` |
| 2 | 上記 + `item_name`(string) / `item_price`(number) | `nested-rows.json` | **明細2項目が消失** |
| 3 | `store_name`(integer) | `normalized-error.json` | エラー時の形・`type_mismatch` |
| 4 | **ドキュメントのクイックスタートを一字も変えず**（両フィールド型なし） | `quickstart-as-documented.json` | **400。両フィールドが `Required` で弾かれる。課金なし**（2026-08-19） |

---

## 1. 実測で確定した事実

| # | 事実 | 根拠 |
|---|---|---|
| F1 | `type` は全フィールドで必須 | コール0が `fields.0.type: Required` で400 |
| F2 | `type: "string"` では `normalized` が **cells にもツリーにも一切現れない** | コール1。`cells["rows[0].store_name"]` に `normalized` キー自体が無い |
| F3 | パス表記は **ブラケット記法** `rows[0].store_name` | コール1・3 |
| F4 | `rows[]` は**宣言なしで自動生成される**。画像内の伝票を検出して分割 | コール1（レシート2枚 → `rows` 2要素） |
| F5 | `cells["rows[0]"]` に**行全体の box / quad** が返る | コール1・3 |
| F6 | 型不一致は `normalized.error` と `review.reasons` の**両方**に出る | コール3 → `"reasons": ["type_mismatch"]` |
| F7 | 失敗時も `normalized` キーは消えない。`{value: null, error, type, method}` | コール3 |
| F8 | 失敗時の `data.normalized` 側は `null`（キーは残る） | コール3 |
| F9 | `verified: true` は `ocr_confidence: 0.8032` でも立つ。**信頼度の閾値ではない**。※v81 当時（8/20 以前）の観測。v82 以降 `verified` は review の判定（検査が走って flagged が無ければ `true`・あれば `false`・検査対象外は `null`）になったが、信頼度の閾値でないことは変わらない（7-4 参照） | コール1（flagged なしセルの最低値） |
| F10 | 同一画像・同一宣言でも**値の表記と座標が動く** | `"¥2,045"` vs `"2,045"` / box ymax 139 vs 117 |
| F11 | `normalized` 成功時は `{value, type, method}`。`method: "deterministic"` | コール1 |
| F12 | 実測レイテンシ 4s / 13s / 14s / 15s（n=4、コールド含む可能性あり） | ドキュメント記載の p90 10.5s を超過。記録継続 |

※ F9 の数値は 2026-08-22 に訂正。当初「0.799 / コール1」と書いていたが、0.799 はコール3（`samples/normalized-error.json`）の `type_mismatch` が立ったセルの値で、v82 以降なら `verified: false` になる例。コール1（`samples/first-response.json`）で flagged なし・`verified: true` のセルの最低値は 0.8032。

### F13（要確認・最重要）: 解決できなかったフィールドは痕跡を残さない

コール2で4フィールド宣言したが、`values` に返ったのは `store_name` と `total` のみ。`item_name` / `item_price` が消えた。

そして `review` は健全な顔をしている:

```json
{ "unit":"field", "declared":4, "returned":4, "boxed":4, "verified":4, "flagged":[], "by_reason":{} }
```

コール1（2フィールド × 2伝票）も `declared: 4` だったので、**`declared` はリクエストの宣言数ではなく解決できたセル数**。したがって `declared` と `returned` の比較では欠落を検出できない。

→ **未検証。** `jq '.data.cells | keys' samples/nested-rows.json` で cells 側にも不在かを確認すること。不在なら「誤読は `review` に上がるが、不在は上がらない」という指摘が成立する。

ただし原因が2通りあり、意味がまったく違う:
- (a) 単に検出できなかった → 純粋な「不在に合図が出ない」問題
- (b) `rows[]` が伝票単位で割れたため、1伝票に複数出る明細項目の置き場が無かった → **構造の制約。デモの設計自体に影響**

**(a)/(b) が決まるまで、この件を指摘として書かない。**

---

## 2. 当初設計（ドキュメントだけから組んだ設計）の要修正箇所

| 当初設計の項目 | 記述 | 修正 |
|---|---|---|
| API 実装要点 | 「`data.normalized`（スカラー型を宣言したときのみ）」 | 不正確。`string` はスカラーだが付かない（F2）。ドキュメント原文が同じ書き方なら、それ自体が指摘項目 |
| 検算の3状態 | 検算3状態の判定条件 | 条件式は正しい（F7・F8）が、**`type_mismatch`（F6）を考慮していない**。下記 §3 参照 |
| フィードバック目玉1 | 「クイックスタートのcurl例に `type` が入っていないため」 | **前提が未確認。** `type` 必須（F1）なら、その例はそもそも実行できない。ドキュメント実物の確認が先 |
| フィードバック目玉1 | 「型を宣言しない限り痕跡が残らない」 | 機構が変わった。型は宣言を強制される。にもかかわらず `string` を選んだ読み手には正規化が最後まで見えない（F2）。**元より強い形になる** |

---

## 3. 設計上の決定事項（実測を踏まえて）

### D1: `review.flagged` をそのまま要確認に流さない

F6 より、型不一致は `review.reasons: ["type_mismatch"]` を立てる。

→ **「一式」に `type: "integer"` を宣言したとき、`conventional_token` も `type_mismatch` を立てる可能性が高い。** 立てるなら、素朴に `review.flagged` を要確認へ流す実装は、書類として正しい「一式」を誤読と同じ棚に落とす。

**業務層でAPIが立てたフラグを意図的に降ろす処理が必要。** 当初設計が「設計の核」と呼んだ検算3状態の3行目（対象外）は、実装上の必須要件に格上げされた。制作説明（納品物4）の主要な論点にする。

→ 未実測。「一式」が印字された紙を1枚撮って1コール叩くのが最短。伝票1番の作成より先でよい。

### D2: オーバーレイは検算に使ったのと同一レスポンスから描く

F10 より座標が動く。検算結果と座標を別コールから取ると枠が本文とズレる。**同一レスポンスに検算結果と box を束ねて保持する。**

### D3: 要確認への振り分けに `verified` を単独で使わない

`verified` からは `normalized.error` の種別が分からないため（v81 の文字照合でも v82 以降の review 判定でも同じ）。`conventional_token`（書類として正しい慣用表記）も
`not_numeric`（誤読の疑い）も、`verified` の上では同じ「フラグあり」にしか見えない。
判定は `normalized.error` と `review.reasons` を主軸に組む。

- v81 当時の根拠は F9（`verified` は信頼度の閾値ではない）だった
- v82 以降 `verified` は review の判定になったが、伝えるのは「フラグが立ったか」だけで、
  種別の区別は依然 `normalized.error` を読むしかない（7-4 参照）
- 実例: `fixtures/resp-conventional-token.json` の `items[0].qty` は `verified: false` だが
  `normalized.error: conventional_token` なので要確認ではなく対象外（`docs/space-ocr-engine-v82-v83.md`）

### D4: オーバーレイは行単位の box を使う

F5 より `cells["rows[0]"]` に行全体の box がある。セル枠の合成が不要になる。

### D5: 突合キーは正規化してから使う

`store_name` に改行が入る（`"KINSHO\n布施店"`）。表示・突合の双方で前処理が要る。

---

## 4. 未解決ブロッカー（実装より先に潰す）

### B1: `rows[]` の正体 — 伝票単位か、繰り返し単位か

**このデモは「明細行ごとに OK / NG / 対象外へ振り分ける」のが核。ここが決まらないと検算ロジックの形が決まらない。伝票を印刷する前に決着させる。**

次の1コールで判定:

```bash
curl -X POST https://api.space-ocr.com/ocr/fields \
  -H "Authorization: Bearer $SPACE_OCR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "image": "https://space-ocr.com/samples/two-receipts.jpg",
    "imageType": "url",
    "fields": [
      {"name":"item_name","type":"string"},
      {"name":"item_price","type":"number"}
    ]
  }' | tee samples/items-only.json | jq '.data.values, .data.review'
```

| 結果 | 意味 | 次の手 |
|---|---|---|
| `rows[]` が商品点数ぶん並ぶ | `rows` は繰り返し単位。ヘッダと明細は同一コールに同居できない | 1画像に2コール構成へ。この設計判断自体がフィードバック項目 |
| `rows[]` が2つのまま、中に配列が生える | ネスト対応あり | 明示的な宣言構文をドキュメントで確認 |
| また空 | 明細が取れない | **デモの前提が崩れる。当日中にクライアントへ確認** |

### B2: 配列 / オブジェクトのフィールド宣言構文

`fields[].type` に `array` / `object` を取れるか。子フィールドの書き方。ドキュメントまたは MCP サーバー（`https://mcp.space-ocr.com/mcp`）で確認。

### ~~B3: クイックスタートのcurl例に `type` があるか~~ → **決着（2026-08-19）**

ドキュメント https://space-ocr.com/ja/docs の「5分クイックスタート」の実物を確認した。

```bash
curl -X POST https://api.space-ocr.com/ocr/fields \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "image": "https://space-ocr.com/samples/two-receipts.jpg",
    "imageType": "url",
    "fields": [{ "name": "store_name" }, { "name": "total" }]
  }'
```

**`type` は入っていない。** そしてこれを一字も変えずに実行すると **HTTP 400 で失敗する**（保存: `samples/quickstart-as-documented.json`）。

```json
{"error":{"code":"validation_failed","message":"request body validation failed","requestId":"req_msz3yk5a_debc01"},
 "details":{"issues":[
   {"path":"fields.0.type","code":"invalid_type","message":"Required"},
   {"path":"fields.1.type","code":"invalid_type","message":"Required"}]}}
```

宣言した2フィールドの**両方**が `Required` で弾かれる。課金なし（実行前後で `free.used` 5→5 / `balance` 2000→2000 を `GET /amount` で確認）。

**→ 目玉1は元より強い形になった。** 「型を宣言しない限り `normalized` の痕跡が残らない」ではなく、**ドキュメント冒頭の5分クイックスタートをコピーすると最初の1コールが動かない**。読み手は正規化に辿り着く前に、まず実行できない例で詰まる。

なお `POST /ocr/fields` の詳細セクションのリクエスト例には `type` が入っている（クイックスタートだけが古い形で残っている可能性が高い）。

### B4: `conventional_token` は `type_mismatch` を立てるか（D1）

---

## 5. Claude Code への指示順序

1. ~~**B1 のコールを実行**し、`rows[]` の正体を確定する~~ → **決着。`scratch/resp.json` に既に実測があった**（下記）
2. ~~**F13 の検証**~~ → **決着。`required` の有無で挙動が変わる**（下記）
3. ~~B2・B3 をドキュメント / MCP で確認~~ → **決着**（B2 は `type:"array"` + `children`、B3 は上記）
4. ~~ここまでの結果をこの文書に追記~~ → 済
5. ~~**そのあとで**スキャフォールド（wrangler / Hono）に入る~~ → 済（2026-08-19）

**1〜3 が終わるまで実装コードを書かない。** ドキュメントから組んだ設計は実物のレスポンスとズレる、というのは既に4コールで実証されている。

### 2026-08-19 追記: B1・B2 は素振りの時点で既に決着していた

`scratch/` に残っていた実測データ（`resp.json` / `resp_control.json` / `fields.json` / `dryrun_result.md`）を読み直した結果、B1・B2 はこの文書を書いた時点で既に解決済みだったことが分かった。

- **`rows` は API の予約語ではない。** `{name:"items", type:"array", children:[...]}` と宣言すれば `data.values.items` に明細行のオブジェクト配列が返る。パス表記は `items[0].qty`
- **ヘッダと明細は同一コールに同居できる**（1画像2コール構成は不要）
- **F13 の修正**: `declared` は「解決できた葉の数 ＋ `required` で欠落した宣言数」。`required: true` を付けた項目の欠落は `flagged` に `missing` として出る。付けていない項目の欠落は痕跡ゼロ
- **F2 の修正**: `pattern` を持つ string にも `normalized` が生成される（`slip_no` / `order_no` / `items[].code` で実測）
- **B4 の前提が怪しい**: `conventional_token` / `no_year` / `relative_date` / `not_an_integer` / `not_a_date` は OpenAPI に1件も存在せず実測でも返っていない。ただし **`not_numeric` は実測で返る**（`samples/normalized-error.json`）

---

## 6. 変更していないルール（当初設計から継続）

- `.gitignore` は最初のコミット済み。`.dev.vars` はコミットしない
- `samples/*.json` は先方の公開サンプル画像へのレスポンスなのでコミット可。制作説明の一次資料になる
- 公開前チェック（秘密・個人情報・他案件の識別子が作業ツリーと履歴に無いことの確認）は納品直前に必ず実行

---

## 7. エンジン v81〜v83 の仕様変更（2026-08-21 追記）

エンジンが更新され `verified` の意味が変わったことを、`GET /health` で確認した。**認証不要・課金なし**のエンドポイント。

**注意: `engine` は1回目の取得で `null` が返ることがある**（v2.6 の記述によれば5分キャッシュ経由）。
1回で「取得できない」と判断せず、**再取得すること**。実際に1回目 null → 再取得で埋まった。

現在: API契約 **v2.8** / エンジン **v83**（build `52b9a92` / deployed `2026-08-21T06:59:16Z`）

### 7-1. 判定に直接効く変更

| 版 | 日付 | 変更 |
|---|---|---|
| **v83** | 08-21 | `cells[path].evidence.printed_text` 追加。「`values` は印字どおり」というドキュメント記述の**訂正** |
| **v82** | 08-20 | **`verified` の意味変更**。フラグが立てば `false`、何も立たず検査が走れば `true`、検査対象外なら `null`。従来の文字照合は `evidence.text_match` へ移動 |
| **v81** | 08-19 | `FieldSpec` に `near` 追加。新 reason `near_mismatch` / notes に `near_unresolved`。`required` の修正 |
| v72 | 08-16 | v2 応答から単数形 `reason` を削除し `reasons`（ランク配列）に一本化 |
| v71 | 08-16 | **`pattern`/`min`/`max`/`enum`/`review` と `normalized` ツリーの追加** |

**v71 についての訂正**: 当初の設計メモに「`normalized` と `enum` を v2.5 で追加された新機能として書かないこと。
どちらも v2.5 より前のドキュメントに存在していた」と書いたが、**エンジン版数で見ると v71（08-16）で追加**された。
API契約のバージョン（v2.x）とエンジンのバージョン（v7x/v8x）は別系列で、ドキュメントに載っていた時期と
エンジンに入った時期は一致しない。フィードバックに書くときはこの区別が要る。

### 7-2. v83 と 8/20 時点の記録との対応（時系列の事実）

v83 の原文（`engine.changelog`）:

> New evidence key `cells[path].evidence.printed_text` on field extraction: the OCR pass's own reading
> of the glyphs under the value, in reading order. `values` carries the MODEL's rendering and the
> character cross-check folds width, brackets, hyphens, case and whitespace before comparing — so a
> value the model re-spelled (（税抜） as (税抜), a ¥ added or dropped) passes with `verified: true`
> and **a caller reconciling against a master table had nothing to compare with. This is that missing side.**

> Documentation correction, no behaviour change: `values` was described as coming back 'exactly as printed'.
> It is the model's reading of the page, held to the printed text by the character cross-check, which is a
> normalized comparison — not a byte-for-byte copy. **Callers doing exact string matching should use
> `evidence.printed_text`** (or keep comparing normalized).

8/20 時点でこちらが実測から記録していた現象は次の2点で、v83（08-21）の変更内容はその両方に対応している。

1. 品名5件中4件が整形されて返る（`（4個入）`→`(4個入)`、`¥` の増減）。突合する側に比べる相手がない
2. ドキュメントは `values` を「印字されたまま返る」と説明しているが実物は違う

changelog に挙げられている例（`（税抜）`→`(税抜)`、`¥` の増減）も、こちらが記録した現象と同じ形。

因果関係（こちらの記録が反映されたかどうか）は不明。ここでは時系列の事実だけを残す。

### 7-3. `printed_text` の制約（実装前に読むこと）

> Glyphs only — Vision records symbols, not the breaks between them, so inter-word spacing is not
> reconstructed: **compare ignoring whitespace**, and do not read a missing space as proof the page
> prints none. Absent when nothing was matched (no box).

- **空白は再構築されない。** `printed_text` を使っても空白を無視した比較は依然必要
- 「空白が無い」ことを「紙面に空白が無い」証拠として読んではいけない
- マッチしなかったセル（boxなし）には**キー自体が生えない**

つまり `src/util/text.ts` の `normKey`（NFKC＋空白除去）は**引き続き必要**。
`printed_text` は「モデルの読み」と「OCRの読み」の2つ目の材料が手に入るという意味であって、
自前の正規化が不要になるわけではない。

### 7-4. `verified` の意味変更（v82）の影響範囲

**判定ロジックは影響を受けない。** 検算・突合の純関数は `verified` を1箇所も見ていない
（`src/verify/index.ts` に「`verified` を単独で判定に使わない」と明記して設計した。F9 参照）。
v82 はこの判断を追認する形になった。

影響するのは表示とコメントのみ。

| 箇所 | 内容 |
|---|---|
| `src/verify/index.ts:181` のコメント | **誤りになる**。「pattern_mismatch / out_of_range は verified:true のまま」→ v82 では `false` |
| `public/app.js` / `scripts/replay.ts` の「verified」件数表示 | 意味が「フラグなしの件数」に変わる。**むしろ分かりやすくなる** |
| `src/types.ts` の `Cell.verified` / `review.verified` | 型は同じ。意味の注記が要る |

**fixtures はすべて v81 以前**（`evidence` のキーが `source`/`match_ratio`/`ocr_confidence` の3つのみで、
`text_match` も `printed_text` も無い）。とくに `fixtures/resp-control.json` は
`pattern_mismatch` 1件・`out_of_range` 5件・`missing` 1件が立っているのに `verified: true` のままで、
**v82 なら `false` になるはずのケース**。`npm run replay` の判定結果は変わらないが、
表示される「verified」の数は実機と食い違う。

> ※ 2026-08-22 注記: 上の表と段落はこの節を書いた時点（08-21）の状態。その後同日に v83 の応答 `fixtures/resp-conventional-token.json` と `fixtures/resp-photo-p1-noexif.json` を取得したので、「fixtures はすべて v81 以前」は 8/20 以前に取った4本（`resp-control` / `resp-p1-digital` / `resp-photo-p1` / `resp-photo-p2`）に限る話になった（`docs/space-ocr-engine-v82-v83.md`）。表の `src/verify/index.ts:181` は編集前の行番号で、現在は `verify()` の (4)「API が立てたフラグ」直下のコメント。このコメントと `src/types.ts` の注記は 08-22 に対応済み。

### 7-5. `GET /health` のレスポンス全文（2026-08-21 取得）

```json
{
  "status": "ok",
  "version": "v2.8",
  "time": 1787317912330,
  "changelog": [
    {
      "version": "v2.8",
      "date": "2026-08-21",
      "changes": [
        "Field extraction responses carry a new evidence key, `data.cells[path].evidence.printed_text` — what the OCR pass itself read at those coordinates. `values` is the model's reading of the page, and the character cross-check folds full-width forms, brackets, hyphens, case and whitespace before comparing, so a value the model re-spelled (（税抜） as (税抜), a ¥ added or dropped) passes with `verified: true`. Use `printed_text` when you reconcile against a master table by exact string; it does not supersede `values`, since the OCR pass has its own misreads and the two are cross-checked. Glyphs only — spacing between words is not reconstructed, so compare ignoring whitespace.",
        "Stored rows served through GET /view, GET /jobs and the ocr.completed webhook pass the same key through once the result was produced by engine v83 or later; results stored before it simply have no key.",
        "Documentation correction, no behaviour change: several places described `values` as coming back \"exactly as printed\". It is the model's reading held to the printed text by a normalized comparison, not a byte-for-byte copy. The `where` filter on GET /view is unaffected — it already normalized both sides before comparing."
      ]
    },
    {
      "version": "v2.7",
      "date": "2026-08-21",
      "changes": [
        "Synchronous OCR (POST /ocr/fields, /ocr/markdown, /ocr/text) now waits up to 180s for the engine, raised from 110s. Dense or multi-page documents that used to return ocr_engine_timeout can now finish; nothing else about the call changes.",
        "The ocr_engine_timeout message no longer names downscaling as the fix. Density, not pixel count, is the usual cause — it now points at splitting the document into single pages or moving to the async /upload path.",
        "GET /health carries this changelog under the top-level `changelog` key, beside `version`. The engine's own history stays under `engine.changelog`."
      ]
    },
    {
      "version": "v2.6",
      "date": "2026-08-19",
      "changes": [
        "GET /health reports the engine that served the call under `engine` — version, deploy build stamp and the engine's caller-facing changelog, proxied through a 5-minute cache.",
        "The contract version is written `v2.x` on every surface that carries it: GET /health, openapi info.version, and the `apiVersion` field of webhook envelopes, which said \"v1\" while already sending v2-shaped payloads."
      ]
    }
  ],
  "engine": {
    "version": "v83",
    "build": {
      "sha": "52b9a92",
      "deployed_at": "2026-08-21T06:59:16Z"
    },
    "changelog": [
      {
        "version": "v83",
        "date": "2026-08-21",
        "changes": [
          "New evidence key `cells[path].evidence.printed_text` on field extraction: the OCR pass's own reading of the glyphs under the value, in reading order. `values` carries the MODEL's rendering and the character cross-check folds width, brackets, hyphens, case and whitespace before comparing — so a value the model re-spelled (（税抜） as (税抜), a ¥ added or dropped) passes with `verified: true` and a caller reconciling against a master table had nothing to compare with. This is that missing side. Evidence only: `values` is unchanged, and the OCR pass has its own misreads, which is why the two are cross-checked rather than one overwriting the other. Glyphs only — Vision records symbols, not the breaks between them, so inter-word spacing is not reconstructed: compare ignoring whitespace, and do not read a missing space as proof the page prints none. Absent when nothing was matched (no box).",
          "Documentation correction, no behaviour change: `values` was described as coming back 'exactly as printed'. It is the model's reading of the page, held to the printed text by the character cross-check, which is a normalized comparison — not a byte-for-byte copy. Callers doing exact string matching should use `evidence.printed_text` (or keep comparing normalized)."
        ]
      },
      {
        "version": "v82",
        "date": "2026-08-20",
        "changes": [
          "MEANING CHANGE on the v2 surface: `cells[path].verified` is now the review verdict, not the character cross-check. It is False whenever the cell is flagged (any reason, including declared rules like `pattern_mismatch`), True when nothing is flagged and a check actually ran, and null when nothing was checkable (geometry-only units such as table containers and row unions). Previously a flagged cell could still report `verified: true`, which read as 'this value is correct'.",
          "New evidence key `cells[path].evidence.text_match` (boolean) carries the character cross-check that `verified` used to hold, beside `match_ratio`. Its failure has always had its own review reason (`text_mismatch`), so nothing is lost: a flagged cell can still say the characters matched and a declared rule caught it.",
          "`review.verified` follows the same verdict meaning — it counts units that passed review, no longer units whose characters matched. Expect a lower number on documents that carry flags. When per-unit cells are not returned (include_elements / include_blocks off) it falls back to the character-match tally."
        ]
      },
      {
        "version": "v81",
        "date": "2026-08-19",
        "changes": [
          "New FieldSpec key `near` (string or list): declare the printed vocabulary a value is expected to sit beside (e.g. 御中/様 for an addressee, 登録番号/〒/TEL for an issuer block). A value anchored away from every declared term is flagged with new review reason `near_mismatch`; when no declared term is printed on the page the check abstains and reports `near_unresolved` in review notes. Never shown to the model — verification only.",
          "`required` fix: a row that dropped a required key entirely (key absent, not empty) is now flagged `missing` at its concrete row path — previously a sibling row carrying the column masked the omission.",
          "/health now reports engine version, deploy build info and this changelog."
        ]
      },
      {
        "version": "v77",
        "date": "2026-08-18",
        "changes": [
          "Language-detection hardening: a low-confidence language probe is now cross-checked by a parallel image judge, fixing a class of wrong-script transcriptions on documents with no language hint."
        ]
      },
      {
        "version": "v75-v76",
        "date": "2026-08-17",
        "changes": [
          "Coordinate quality on rotated column-ladder slips: row-union tightening re-enabled and cross-column anchors re-anchored; wrong boxes are pruned (a missing box is reported instead of a wrong one)."
        ]
      },
      {
        "version": "v72",
        "date": "2026-08-16",
        "changes": [
          "v2 responses: every flagged entry and cell verdict carries `reasons` (ranked array, index 0 primary); the redundant singular `reason` key was removed from v2 surfaces."
        ]
      },
      {
        "version": "v71",
        "date": "2026-08-16",
        "changes": [
          "New FieldSpec keys `pattern`/`min`/`max`/`enum`/`review`, new review reasons `type_mismatch`/`out_of_range`/`pattern_mismatch`, and a `normalized` tree (computable values parsed from the printed text) beside `values`. Declarations never reach the model; requests that declare nothing get byte-identical responses."
        ]
      }
    ]
  }
}
```


---

## 8. 応答時間の実測一覧（転記: 2026-08-24）

制作中の作業記録・保存済み応答に散っていた応答時間の実測を、1か所に転記した（転記後に元の記録と突き合わせ済み）。
「スクリプト直送」は保存済み画像の base64 を curl / スクリプトでそのまま送る経路、「ブラウザ UI」は
`public/app.js` が canvas で JPEG q0.85 に再エンコードしてから送る経路。**同じ画像でも経路が違えば送信バイト列は
同一とは言えない**ため、経路をまたぐ行は同一条件の比較として扱わないこと。

| 日付 | 入力 | 宣言 | 送信経路 | 送信サイズ | 応答時間 | エンジン |
|---|---|---|---|---|---|---|
| 2026-08-18 | 公開サンプル two-receipts.jpg（URL 指定） | 2〜4項目 | curl | — | 4s / 13s / 14s / 15s（n=4。内訳は未記録で、うち 1 本は 400 応答＝OCR 未実行の可能性あり） | 記録なし |
| 2026-08-18 | デジタル画像 P1（2479×3508） | 32項目 | スクリプト直送（sips q85 の JPEG を生 base64） | base64 696,060 バイト | 27.0秒 | 記録なし |
| 2026-08-19 | デジタル画像 P1（同上） | 32項目 | ブラウザ UI（canvas q0.85 再エンコード） | JSON ボディ 696,097 バイト | 24,188 ms | 記録なし |
| 2026-08-20 | 写真 P1（EXIF あり、data.image 3000×4000） | 32項目 | ブラウザ UI | — | 38,629 ms | 記録なし |
| 2026-08-20 | 写真 P2 | 32項目 | ブラウザ UI | — | 25,466 ms | 記録なし |
| 2026-08-21 | 生成画像 1240×1754（印刷・撮影なし） | 16項目 | スクリプト直送 | — | 9秒 | v83 |
| 2026-08-21 | 写真 P1 EXIF なし（4000×3000） | 32項目 | スクリプト直送 | — | 31秒 | v83 |
| 2026-08-24 | 公開サンプル two-receipts.jpg（URL 指定） | 4項目（type 無しの 2 フィールド宣言 → 2 伝票の rows に展開。review.declared=4） | curl | — | 8.3秒 | v87 |

各行の転記元: 08-18 URL＝本書 F12。08-18 直送＝素振りの作業記録（27.0秒・base64 696,060 バイト・Idempotency-Key
`dryrun-p1-digital-01`）。08-19 UI＝実機初回の作業記録（24,188 ms・リクエスト 696,097 バイト・data.image 2479×3508）。
08-20 の2件＝`fixtures/resp-photo-p1.json` / `fixtures/resp-photo-p2.json` の `_timings`（ocrMs 38629 / 25466）。
08-21 の2件＝`docs/space-ocr-engine-v82-v83.md` 実測1・実測2。08-24＝`samples/quickstart-type-omitted-20260824.json`
（requestId `req_mt6z2d6a_a2c6aa`、1スキャン消費・無料枠 15→16）。
公称値はドキュメント「画像サイズと応答時間」: 「観測分布は p50 7.2 秒 / p90 10.5 秒（SLA ではありません）」。
