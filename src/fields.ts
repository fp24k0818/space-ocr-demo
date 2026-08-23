/**
 * space ocr /ocr/fields に渡す FieldSpec。
 *
 * これは素振りで実測検証済みの宣言（v0）。
 * fixtures/resp-p1-digital.json がこの宣言に対する応答で、
 * 32項目すべてが declared/returned/boxed/verified を通過し、flagged 0件・notes 0件だった。
 * fixtures/fields.json と同内容。一字も変えていない。
 *
 * 宣言の設計意図:
 * - required: true は「必ず印字される項目」だけに付ける。
 *   required を付けないフィールドが解決できなかった場合、review.declared にも flagged にも
 *   一切痕跡が残らない（無音で消える）。逆に付けすぎると合図が埋もれる。
 * - pattern は突合キーの誤読を突合の手前で捕まえるため。
 *   JSON-Schema セマンティクスでアンカーなしの部分一致なので ^...$ を自分で書く必要がある。
 * - review: "off" は自由記述列（品名）のフラグで、合計や登録番号のフラグが埋もれるのを防ぐため。
 *   ただし "off" が伏せるのはエンジンが推論する理由（text_mismatch / low_ratio /
 *   ambiguous_occurrence …）だけで、missing と宣言制約違反は伏せない。
 *   代償として「品名の異常は API 側から一切上がってこない」ので、
 *   品名の検出手段は verify/match.ts の正規化突合だけになる。
 * - label は紙面にそのラベルがちょうど1回だけ印字されているときだけ発動する。
 *   外れても値は返るが review.notes に label_unresolved が出るだけなので、notes の監視が必須。
 *
 * enum を今日は付けない理由:
 * items[].code に enum（マスタの実コード閉集合）を付けると強力だが、enum 違反は
 * pattern_mismatch を返す（仕様書に明記・未実測）。すると「発注に無い品」が
 * 誤読と同じ reason で上がってきて、突合の不一致と区別できなくなる。
 * 行落ち・未登録コードは verify/match.ts の unknown_code / undelivered で検出する設計にしてあるので、
 * enum は判定仕様が固まってから上積みする。
 */
export const FIELD_SPEC = [
  { name: "vendor", type: "string", description: "納品元の会社名" },
  { name: "slip_no", type: "string", required: true, pattern: "^DN-\\d{5}$", label: "納品書番号" },
  { name: "order_no", type: "string", required: true, pattern: "^PO-\\d{4}$", label: "発注番号" },
  { name: "issue_date", type: "date", description: "発行日" },
  {
    name: "items",
    type: "array",
    description: "明細行",
    children: [
      { name: "code", type: "string", pattern: "^ITM-\\d{3}$", description: "商品コード" },
      { name: "name", type: "string", review: "off", description: "品名" },
      { name: "qty", type: "integer", min: 1, max: 9999, description: "数量" },
      { name: "unit_price", type: "number", description: "単価" },
      { name: "amount", type: "number", description: "金額" },
    ],
  },
  { name: "subtotal", type: "number", label: "小計" },
  { name: "tax", type: "number", label: "消費税" },
  { name: "total", type: "number", required: true, label: "合計" },
] as const;
