# エンジン v82/v83 の実測（2026-08-21）

`GET /health` で確認した仕様変更（`docs/space-ocr-findings-day1.md` 7章）を受けて、
未検証のまま残っていた2項目を実測した。**消費は合計2スキャン**（無料枠 12 → 14 / 100。残高2000は不変）。

---

## 実測1: `conventional_token` は実在する

**結論: 返る。** デモの核である「検算3状態」の3つ目（対象外）は、この語彙に乗せてよい。

- 入力: `fixtures/conventional-token-test.png`（生成元 `tools/conventional-token-test.html`）
  数量列の1行目に「一式」を印字した3行の表。印刷・撮影はしていない
- 宣言: `items[].qty` に `type: "integer"`
- 応答: `fixtures/resp-conventional-token.json`（9秒 / `data.image` 1240×1754）

### 「一式」のセルの全内容

```json
{
  "items[0].qty": {
    "box": {
      "xmin": 290,
      "ymin": 124,
      "xmax": 311,
      "ymax": 132
    },
    "quad": [
      {
        "x": 290,
        "y": 124
      },
      {
        "x": 311,
        "y": 124
      },
      {
        "x": 311,
        "y": 132
      },
      {
        "x": 290,
        "y": 132
      }
    ],
    "verified": false,
    "review": {
      "reasons": [
        "type_mismatch"
      ]
    },
    "evidence": {
      "text_match": true,
      "source": "token_id",
      "match_ratio": 1,
      "printed_text": "一式",
      "ocr_confidence": 0.9761
    },
    "normalized": {
      "value": null,
      "error": "conventional_token",
      "type": "integer",
      "method": "deterministic"
    }
  }
}
```

### ここに v82・v83 の変更が同時に現れている

| キー | 値 | 意味 |
|---|---|---|
| `verified` | **`false`** | **v82の新仕様**。フラグが立ったので false。旧仕様なら文字照合が通っているので true だった |
| `evidence.text_match` | **`true`** | **v82で追加**。文字照合そのものは成功している |
| `evidence.printed_text` | **`"一式"`** | **v83で追加**。OCRパスが読んだ字形 |
| `normalized.error` | `conventional_token` | 「書類がそう印字している慣用表記」 |
| `review.reasons` | `["type_mismatch"]` | ドキュメントの記述どおり、error の種類に関わらず reason は type_mismatch |

**このデモが主張したいことが、1セルの中に揃っている。**
文字は正しく読めている（`text_match: true` / `printed_text: "一式"` / `ocr_confidence: 0.9761`）のに、
宣言した `integer` として解釈できないので `verified: false`。
**「読み取りの失敗」と「書類がそう印字している」が、APIの応答だけで区別できる。**

旧仕様（v81以前）では `verified: true` のままだったので、この区別は `normalized.error` を読まないとできなかった。
**v82 で `verified` が判定になったことで、`verified: false` かつ `text_match: true` という組み合わせが
「誤読ではない不一致」の目印になった。**

### review 全体

`declared 16 / returned 16 / boxed 16 / verified 15`、`flagged` は `items[0].qty` の1件のみ。
**`verified` が 16 ではなく 15 になっている**のが v82 の挙動（フラグのある文書では数が減る）。

### 実装への影響

`src/verify/policy.ts` の `KNOWN_NORMALIZE_ERRORS` に `conventional_token: { class: "conventional" }` を
既に置いてあり、`classifyNormalizeError` が `"conventional"` を返せば `verify/index.ts` が
その行を `excluded`（対象外）にする。**判定の道筋は実装済みで、あとは実データが通るだけ。**

ただし `classifyRow()` が常に `"normal"` を返すスタブのままなので、
`decideFlag` による「APIが立てたフラグを業務層で降ろす」経路はまだ空振りする。
`normalized.error` 由来の除外（`verify/index.ts` の (1)）は動くので、
**「一式」の行は対象外に落ちる**が、`review.flagged` の降格は未実装。

---

## 実測2: EXIF が無いと画像は回転されない

**結論: `data.image` は送信した向きのまま。座標系も回転しない。**

- 入力: `fixtures/note-p1-photo-0357-noexif.jpg`（`photos/note-p1-photo-0357.jpg` から APP1(Exif) を削除）
  元画像には **`Orientation: 6`（時計回り90度回転して表示）** が入っていた
- 応答: `fixtures/resp-photo-p1-noexif.json`（31秒）

### data.image の比較

| | 送信 | `data.image` | 判定 |
|---|---|---|---|
| **EXIF あり**（`Orientation: 6`） | 4000×3000 | **3000×4000** | EXIF に従って回転された |
| **EXIF なし** | 4000×3000 | **4000×3000** | **回転されない** |

**つまり回転補正は EXIF の Orientation に従っているのであって、
「紙が傾いているのを画像処理で立て直している」わけではない。**

8/20 の実測で「送信 4000×3000 → `data.image` 3000×4000」を見て
「ページの向きを検出してまっすぐに直す工程が効いた」と解釈したが、**これは不正確だった**。
実際は EXIF の回転指示が適用されただけ。EXIF を外すと横倒しのまま処理される。

### 同一フィールドの quad（座標系）

`data.image` を基準にピクセル換算した値。

| フィールド | EXIF あり（3000×4000基準） | EXIF なし（4000×3000基準） |
|---|---|---|
| `slip_no` | `(2271,672) (2514,664) (2514,704) (2271,712)` | `(664,483) (704,483) (704,726) (664,726)` |
| `order_no` | `(2277,776) (2484,776) (2484,816) (2277,816)` | `(772,516) (812,516) (816,723) (776,723)` |
| `total` | `(2478,2576) (2709,2576) (2709,2628) (2478,2628)` | `(2568,291) (2632,291) (2632,522) (2568,522)` |

**EXIF あり**では quad が横長（文字が水平）、**EXIF なし**では縦長（文字が90度倒れている）。
座標は常に `data.image` の座標系で返るので、**オーバーレイを描くときは
`data.image` の向きに合わせて画像側を回転させる必要がある**（送信した画像の向きではない）。

### 読み取り精度への影響

**値は全項目一致した**（`slip_no` / `order_no` / `issue_date` / `subtotal` / `total` すべて同じ）。
横倒しでも文字は読める。

ただし**座標の取得で差が出た**。

| | boxed | verified | flagged |
|---|---|---|---|
| EXIF あり | 32 | 32 | 0件 |
| **EXIF なし** | **30** | **30** | **2件**（`items[3].code` と `items[3].qty` が `nobox`） |

`nobox` は**エンジン側が推論する reason**（ドキュメントの12語に含まれる）で、
「値は返ったが座標が取れなかった」を意味する。v75-v76 の changelog に
「wrong boxes are pruned (a missing box is reported instead of a wrong one)」とあり、
**誤った枠を返すより枠なしを報告する**方針。横倒しだと枠の推定が難しくなる分、これが出やすい。

### 実装への影響

- ブラウザ経由（`public/app.js`）は `createImageBitmap(file, {imageOrientation: "from-image"})` で
  **EXIF を適用してから canvas に描き直す**ので、送信時点で正立している。
  実際 8/20 に UI から送ったときの `data.image` は 3000×4000 だった
- したがって**このデモの経路では EXIF なし画像は発生しにくい**。ただし
  「EXIF を落とすツールを通した画像」「スクリーンショット」などでは起こりうる
- **オーバーレイの実装では `data.image` を唯一の基準にする**。送信した画像の寸法・向きを前提にしない

---

## この2回で確認できた v82/v83 の実物

`evidence` のキーの比較。

| 応答 | 取得日 | evidence のキー |
|---|---|---|
| `resp-photo-p1.json` | 08-20（v81以前） | `source` / `match_ratio` / `ocr_confidence` |
| `resp-conventional-token.json` | 08-21（v83） | 上記 + **`text_match`** + **`printed_text`** |
| `resp-photo-p1-noexif.json` | 08-21（v83） | 上記 + **`text_match`** + **`printed_text`** |

**既存の fixtures（8ファイル）はすべて v81 以前**なので、`npm run replay` は旧仕様の応答で動く。
判定は `verified` を見ていないので結果は変わらないが、**表示される「verified」の数は実機と食い違う**。

---

## 残った未検証

| 項目 | 状態 |
|---|---|
| `printed_text` を突合に使ったときの精度 | **未検証**。品名の突合を `values` から `printed_text` に替えると一致率がどう変わるか |
| `near` / `near_mismatch`（v81） | **未検証**。宣言していないので出ていない |
| `enum` 違反が `pattern_mismatch` を返すか | **未検証**（ドキュメントに記載あり） |
| `review: "off"` の抑制効果 | **未検証** |
| `no_year` / `relative_date` / `not_an_integer` / `not_a_date` | **未検証**。`conventional_token` と `not_numeric` は実測済み |
