# 公式 Claude Code プラグインの確認ログ（2026-08-19）

対象: space ocr 公式の Claude Code プラグイン `claude-space-ocr-skill` v0.3.2（最終コミット 2026-07-09 / MIT）

space ocr の開発者本人が公開している Claude Code プラグイン。
**このデモの成果物が並ぶ場所の既存作品**なので、作法を合わせるために読んだ。

---

## 1. 何をするプラグインか

Python 3.8+ / 標準ライブラリのみ（`urllib` / `json` / `base64` / `argparse`）で書かれた CLI ラッパー1本と、
エージェント向けの振る舞いルール（`SKILL.md`）で構成される。**ビルドステップも依存もゼロ**が売り。

エンドポイントをほぼ網羅した薄いラッパーで、`balance` / `ocr` / `space` / `view` / `query` /
`create` / `upload` / `job` / `edit` / `remove` / `templates` の11コマンド。

### 既定は MySpace 経由。`/ocr/fields` 直叩きは例外扱い

`SKILL.md` の振る舞いルール1が優先順位を定義している。

> **Store, don't dump — default to upload.** For anything you might want to look at again,
> go `create sheet` → `upload`, not direct `ocr`. […] Reserve a direct `ocr` call for
> transient one-off lookups you don't need to keep.

理由はコンテキスト膨張と drift の回避（README「Why this exists」）。

---

## 2. 【最重要】`api.md`（"Full endpoint spec" を自称）が現行の応答構造と食い違っている

`skills/space-ocr/references/api.md` の記述と、こちらの実測（`fixtures/resp-p1-digital.json`）の対応。

| `api.md` の記述 | 実測の現行構造 |
|---|---|
| `data` の下に実フィールド値が直接 ＋ `field_bboxes` | `data.values` / `data.cells` / `data.review` / `data.normalized` / `data.image` |
| `bbox` | `box` |
| `vertices` | `quad` |
| `bbox_source` | `evidence.source` |
| `match_ratio` | `evidence.match_ratio` |
| `text_verified` | `verified` |
| （記載なし） | `evidence.ocr_confidence` |
| （記載なし） | `review`（`reasons` / `flagged` / `by_reason` / `notes`） |
| （記載なし） | `normalized`（値の正規化。`api.md` の `normalized` は座標の 0–1000 正規化の意味だけ） |
| FieldSpec は `name` / `type` / `description` / `children` の **4プロパティ** | **11プロパティ**（＋ `required` / `label` / `pattern` / `min` / `max` / `enum` / `review`） |
| `type` は `string` / `array` の **2値** | `string` / `number` / `integer` / `date` / `array` / `object` の **6値** |

エラーコードも食い違う。

- `api.md` のみ: `no_text`
- 公式ドキュメントのみ: `unauthorized` / `rate_limited` / `ocr_engine_timeout` / `storage_error` / `internal_error`

`api.md` の冒頭は自己申告で「Full endpoint spec for the `space-ocr` skill」。バージョンや日付の記載はない。

**公式ドキュメントは `GET /jobs/{jobId}` の説明で「同じ v2 構造」という語を使っている。**
つまりベンダー自身が応答構造の世代交代を認識していて、**プラグインの `api.md` だけが旧世代のまま残っている**。

### なぜこれが重要か

`enum` と `normalized` が見えない場所が、これで **4か所**になった。

| # | 場所 | 状況 |
|---|---|---|
| 1 | ベンチマーク記事 | `enum` / `pattern` / `normalized` が1度も登場しない。「合意された誤り」の対処をアプリ側の業務ルールに委ねている |
| 2 | コンソールUI（シート列設定） | 指定できるのは 列名 / 型 / 必須 / 抽出ヒント / ラベル の5つだけ |
| 3 | ドキュメントの5分クイックスタート | `type` が無く、コピーすると400になる |
| 4 | **公式 Claude Code プラグインの `api.md`** | **4プロパティしか載っていない。しかも "Full endpoint spec" を自称** |

散発的な記述漏れではなく、**構造的に一貫したパターン**。
「見えているもの＝座標と検証フラグ」「見えていないもの＝正規化と制約検査」が4か所で揃っている。

なお `pattern` / `enum` / `min` / `max` / `review` が実在することは、こちらの実測で確認済み
（`fixtures/resp-control.json` に `pattern_mismatch` 1件・`out_of_range` 5件・`review.notes` 2件）。
公式ドキュメント `/ja/docs` にも原文がある。**プラグイン側のドキュメントが古いだけ。**

---

## 3. プラグインがカバーしていない範囲（このデモとの関係）

| 領域 | プラグイン |
|---|---|
| 誤読の検出 | エンジン任せ。`text_verified` を読んで「人が見るべき」と伝えるだけ。クライアント側の検出ロジックはゼロ |
| **検算** | **無い。しかも意図的に禁止している**（後述） |
| **要確認への振り分け** | **散文的な指示のみ。** `SKILL.md` が「`text_verified: false` のセルは人間確認に回せ」とエージェントに依頼するだけで、ステータス列・閾値・区分は存在しない |
| 外部マスタとの突合 | 無い。参照データを読む機構がない |
| 外部システム連携 | 無い。ストレージは space ocr 自身のシートのみ |
| 検算・突合の再現性 | LLM の裁量に委ねられており、保証がない |

→ **このデモと重複しない。** プラグインの振る舞いルール4（「不確実なものを flag せよ」）が終わる地点から、このデモが始まる。
プラグインが LLM の散文的裁量に委ねている「要確認の切り分け」を、こちらは決定的なルールとして実装している。

---

## 4. ハウスルール「逐語抽出」との整合（設計上の重要点）

3つの公式スキーマ（`schema_invoice.json` など）の `prompt` が、正規化と計算を明示的に禁止している。

> IMPORTANT — extract every value EXACTLY as printed on the page (verbatim). Do NOT normalize,
> reformat, translate, round, or compute anything […] never sum, infer, or derive a number
> (such as a subtotal/total) that is not actually shown.

理由も `SKILL.md` に書かれている。

> reformatted or derived values can't be anchored to the page, so their boxes drift

**このデモはこのルールと衝突しない。** 確認した根拠:

1. 禁止されているのは **モデルに正規化・計算をさせること**。`normalized` は決定的パース（`method: "deterministic"`・追加のモデル呼び出しなし）なので別物
2. このデモは `values`（逐語）を `Slip` に保持したまま、検算には `normalized` を使い、**判定結果を別の列として付加する**構造になっている。元の逐語値と座標は失われない
3. 検算（数量×単価、明細合計＝小計）は**アプリ側**で行っており、APIに計算させていない

→ ハウスルールを守った上で検算層を足している。**この整合を README に明記する価値がある。**

---

## 5. 作法（成果物を並べるために合わせる点）

| 項目 | プラグインの作法 |
|---|---|
| ドキュメント構成 | **3層に分離**。`README.md`（人間向け）/ `SKILL.md`（エージェント常時ロード）/ `references/api.md`（オンデマンド）。コンテキスト節約が意図 |
| README の型 | H1 + H2 のみ（H3を使わない）。**絵文字ゼロ・バッジゼロ**。約110行。表は1つだけ（「ユーザーの発話 → 実行コマンド」の対応表） |
| README の中核 | 「Why this exists」が最長セクション。**代替手段（素のLLMに投げる）との対比で存在理由を示す**。問題3点 → 解決3点の構造 |
| 言語 | **全文英語。** 日本語はJSONスキーマの `description` 内のドメイン語彙（`請求書` `御中` `小計`）だけ |
| コメント | 英語・密度は約5%。**「何をしているか」ではなく「なぜ / 何が起きるとどう壊れるか」だけ書く**。セクション罫線コメント、`cmd_<verb>` 命名、`_` 前置プライベート |
| エラー処理 | **ステータス別分岐なし・リトライなし。** 1行で死ぬ。ただし **`requestId` を必ずエラー文に出す**。対処法はコードではなくドキュメントに書き、エージェントに指示する |
| コミット | 英語件名 + `feat:` / `fix:` / `chore:`。`chore: release <version> — <要約>` の定型（em ダッシュ）。**本文に「何が壊れていたか → なぜこう直したか」を書く**。`Co-Authored-By: Claude ...` の先例あり |
| その他 | MIT ライセンス / `CHANGELOG.md`（変更理由と互換性影響を明記）/ README を動作確認1コマンドで締める / **設計判断には必ず理由を書く**（「なぜ `/search` を作らないか」まで書いている） |

### 未決の判断: コメントと README の言語

このデモは現在**日本語**でコメントとドキュメントを書いている。プラグインは**全文英語**。
公式GitHubに並べるなら合わせるべきか、判断が必要。

材料:
- 一方、公式サイトには日本語版ドキュメント（`/ja/docs`）があり、日本語圏の顧客を想定している
- クライアントとのやりとりは日本語
- このデモの題材（納品書・発注データ・「一式」）は日本の商習慣に固有

→ **8/20 の途中共有で聞くほうが早い。** リポジトリ所有者の質問と併せて確認する。

---

## 6. README に書くべき「設計判断の理由」3つ

プラグインが「なぜ `/search` を作らないか」まで書く文化なので、こちらも言語化しておく。

| # | 論点 | 書く内容 |
|---|---|---|
| 1 | **なぜ `/ocr/fields` 直叩きか**（プラグインの推奨はシート経由） | 制約検査（`pattern` / `min` / `max`）とレビュー制御（`review`）は `FieldSpec` にしかなく、`ColumnSpec`（シート列定義）には無い。誤読検出を核にするならこの経路しか選べない |
| 2 | **なぜ検算をAPIではなく下流でやるか** | 導出値はページ座標にアンカーできないため（ハウスルールと同じ理由）。逐語値と座標を保持したまま、判定結果を別列として付加する |
| 3 | **なぜ Google Sheets か**（MySpace のシートがあるのに） | 突合の相手が外部の発注データであり、MySpace は外部データと突合しない。既存の業務スプレッドシート運用に接続する導線を示す意図もある |
