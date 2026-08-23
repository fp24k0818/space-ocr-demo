import type { ArithSummary, LineItem } from "../types";

export interface RowArith {
  index: number;
  /** 数量 × 単価 */
  expected: number | null;
  /** 印字された金額 */
  printed: number | null;
  diff: number | null;
  /** null は判定不能（値が取れなかった） */
  ok: boolean | null;
}

/**
 * 行の検算。数量 × 単価 = 金額。
 * 許容差は ±1円。丸め由来の1円と誤読を分けるため。ゼロ許容だと過検知だらけになる。
 */
export function checkRow(row: LineItem, tolerance: number): RowArith {
  const qty = row.norm.qty;
  const unit = row.norm.unit_price;
  const amount = row.norm.amount;
  if (qty == null || unit == null || amount == null) {
    return { index: row.index, expected: null, printed: amount ?? null, diff: null, ok: null };
  }
  const expected = qty * unit;
  const diff = expected - amount;
  return {
    index: row.index,
    expected,
    printed: amount,
    diff,
    ok: Math.abs(diff) <= tolerance,
  };
}

/**
 * 伝票の検算。明細金額の合計 = 印字された税抜小計。
 *
 * 検算対象を「明細合計＝税抜小計」に限定しているのは、税計算まで踏み込むとデモの焦点がぼけるため。
 * 消費税は表示だけして判定には使わない。
 *
 * excluded に入れた行（値引き・送料など積み上げに乗らない行）は加算しない。
 * 「一式」など行内検算の対象外の行は、金額が印字小計に含まれるので excluded には入れない（呼び出し側で分ける）。
 */
export function checkSlip(
  rows: LineItem[],
  excluded: Set<number>,
  subtotal: number | undefined,
  tolerance: number,
): ArithSummary & { ok: boolean | null } {
  // 明細が1行も無いときに rowSum を 0 にすると、印字小計 0 の伝票と「一致」してしまう。
  // 行が無いのは合計が 0 なのではなく、合計を出す根拠が無い状態。
  let rowSum: number | null = rows.length === 0 ? null : 0;
  for (const row of rows) {
    if (excluded.has(row.index)) continue;
    const amount = row.norm.amount;
    if (amount == null) {
      // 1行でも金額が取れなければ合計は出せない。0として足して「一致」に見せてはいけない
      rowSum = null;
      break;
    }
    rowSum = (rowSum ?? 0) + amount;
  }

  const printedSubtotal = subtotal ?? null;
  const diff = rowSum != null && printedSubtotal != null ? rowSum - printedSubtotal : null;

  // 税は判定に使わない。表示専用。
  // Math.floor(subtotal * 0.1) は浮動小数のゴミを踏む（99768 * 0.1 = 9976.800000000001）ので
  // 整数演算で計算する。
  const taxExpected = printedSubtotal != null ? Math.floor(printedSubtotal / 10) : null;

  return {
    rowSum,
    printedSubtotal,
    diff,
    tolerance,
    taxPrinted: null,
    taxExpected,
    ok: diff == null ? null : Math.abs(diff) <= tolerance,
  };
}
