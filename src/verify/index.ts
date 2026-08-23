import type { Box, Issue, RowVerdict, Slip, Verdict } from "../types";
import { checkRow, checkSlip } from "./arith";
import { matchOrders, type OrderLine } from "./match";
import {
  classifyNormalizeError,
  classifyRow,
  decideFlag,
  issueForUnknownError,
  type RowContext,
} from "./policy";

/**
 * 呼び出し側が宣言した制約に由来する reason。エンジンの推論ではなく、こちらの宣言の結果。
 * near_mismatch は v81（2026-08-19）で追加された reason で、FieldSpec の near 宣言に由来する
 * （現状 src/fields.ts は near を宣言していないので実際には出ない）。
 */
const DECLARED_REASONS = new Set([
  "pattern_mismatch",
  "out_of_range",
  "missing",
  "type_mismatch",
  "near_mismatch",
]);

export interface VerifyInput {
  slip: Slip;
  orders: OrderLine[];
  tolerance: number;
  runId: string;
}

/**
 * 検算・突合・フラグ解釈を束ねて Verdict を作る。
 *
 * この関数（と arith / match / policy）は fetch も env も crypto も触らない純関数。
 * だから保存済みの応答だけで scripts/replay.ts から全経路を検証でき、
 * API を1回も叩かずに（＝課金ゼロ・27秒待ちゼロで）判定ロジックを固められる。
 */
export function verify(input: VerifyInput): Verdict {
  const { slip, orders, tolerance, runId } = input;
  const slipIssues: Issue[] = [];

  /* ---- 宣言レベル: notes ----
   * label_unresolved と type_coerced は flagged にも by_reason にも出ず notes にしか出ない。
   * 「宣言が黙って無効化されている」状態なので、値が返っていても必ず表に出す。 */
  for (const note of slip.notes) {
    slipIssues.push({
      code: "declaration_inert",
      level: "declaration",
      severity: "warn",
      path: note.path,
      message: `宣言が効いていません（${note.issue}）: ${note.description}`,
    });
  }

  /* ---- ヘッダ項目のフラグ ----
   * 納品書番号・発注番号・合計は突合キーと検算の基準になる。
   * ここに pattern_mismatch や missing が立っていたら、明細を見る前に人間が確認すべき。
   * 明細行と違って「どの行か」が無いので伝票レベルの issue として上げる。 */
  for (const [field, reasons] of Object.entries(slip.header.reasons)) {
    for (const reason of reasons) {
      slipIssues.push({
        code: "api_flag",
        level: "slip",
        severity: DECLARED_REASONS.has(reason) ? "block" : "warn",
        path: field,
        message: `API が ${field} に「${reason}」を立てました`,
        apiReasons: [reason],
        ...(slip.header.boxes[field] ? { box: slip.header.boxes[field] as Box } : {}),
      });
    }
  }
  for (const [field, code] of Object.entries(slip.header.errors)) {
    const cls = classifyNormalizeError(code);
    if (cls === "conventional") continue;
    slipIssues.push(
      cls === "unknown"
        ? issueForUnknownError(field, code)
        : {
            code: "normalize_failed",
            level: "slip",
            severity: cls === "business" ? "warn" : "block",
            path: field,
            message:
              cls === "business"
                ? `${field} は業務ルールで補完が必要な値です（${code}）`
                : `${field} を解釈できませんでした（${code}）。誤読の可能性があります`,
          },
    );
  }

  /* ---- 宣言した required が紙面に無かったケース ----
   * required: true を付けたフィールドが欠落すると、values には空文字で現れるが
   * cells には現れず normalized にも現れない。3箇所で挙動が違う。
   * cells に無いので上のループでは拾えないため、flagged 側から回収する。
   * （required を付けていないフィールドの欠落は API 側に痕跡がゼロなので、そもそも回収できない） */
  const knownPaths = new Set(Object.keys(slip.raw.data.cells));
  for (const f of slip.flagged) {
    if (knownPaths.has(f.path)) continue;
    slipIssues.push({
      code: f.reasons.includes("missing") ? "cell_missing" : "api_flag",
      level: "slip",
      severity: "block",
      path: f.path,
      message: f.reasons.includes("missing")
        ? `必須項目 ${f.path} が紙面から読み取れませんでした`
        : `API が ${f.path} に「${f.reasons.join(", ")}」を立てました`,
      apiReasons: f.reasons,
    });
  }

  /* ---- 発注番号の信頼性 ---- */
  const orderNoReasons = slip.header.reasons["order_no"] ?? [];
  const orderNoTrusted =
    slip.header.order_no != null &&
    !orderNoReasons.includes("pattern_mismatch") &&
    !orderNoReasons.includes("missing") &&
    slip.header.errors["order_no"] == null;

  /* ---- 突合 ---- */
  const match = matchOrders(slip, orders, orderNoTrusted);
  slipIssues.push(...match.slipIssues);

  /* ---- 行ごとの判定 ----
   * 「対象外」は2層に分ける（2026-08-23 の決定。実機で一式入りの伝票の明細合計が合わなかったため）。
   *  (a) 行内検算（数量×単価＝金額）のスキップ: 慣用表記（一式）の行は数量が数値にならないので検算しない。
   *      行の状態も「対象外」で、要確認にも登録にも上げない（excluded）
   *  (b) 明細合計への算入: 一式の行でも金額は印字の小計に含まれる。金額が読めていれば積み上げに入れる。
   *      積み上げから外すのは値引き行・送料行だけ（sumExcluded。rowKind が discount / shipping）
   * 一式の行で金額が読めていない場合は checkSlip 側で合計が出せず（null）、伝票検算は判定不能＝安全側（要確認）に倒れる。 */
  const excluded = new Set<number>();
  const sumExcluded = new Set<number>();
  const rows: RowVerdict[] = [];

  for (const row of slip.items) {
    const issues: Issue[] = [];
    const rowKind = classifyRow(row);
    const ctx: RowContext = { row, rowKind, slipHasSubtotal: slip.header.subtotal != null };

    // (1) 正規化エラーの分類。慣用表記だけが「対象外」になり、未知は安全側で要確認に落ちる
    let isExcluded = false;
    for (const [field, code] of Object.entries(row.cellErrors)) {
      const path = `items[${row.index}].${field}`;
      const cls = classifyNormalizeError(code);
      if (cls === "conventional") {
        isExcluded = true;
        continue; // 書類として正しい印字。要確認には上げない
      }
      if (cls === "unknown") {
        issues.push(issueForUnknownError(path, code));
        continue;
      }
      issues.push({
        code: "normalize_failed",
        level: "field",
        severity: cls === "business" ? "warn" : "block",
        path,
        message:
          cls === "business"
            ? `業務ルールで補完が必要な値です（${code}）`
            : `値を数値として解釈できませんでした（${code}）。誤読の可能性があります`,
      });
    }

    // (2) 自前の欠落検出。review.declared では欠落を検出できないため
    for (const field of row.missingNormalized) {
      if (row.cellErrors[field]) continue; // 正規化エラーとして既に報告済み
      issues.push({
        code: "cell_missing",
        level: "field",
        severity: "block",
        path: `items[${row.index}].${field}`,
        message: `${field} の値が取得できませんでした`,
      });
    }

    // (3) 行の検算
    const arith = checkRow(row, tolerance);
    if (arith.ok === false) {
      issues.push({
        code: "row_amount_mismatch",
        level: "row",
        severity: "block",
        path: `items[${row.index}].amount`,
        message: `数量×単価=${arith.expected} に対し印字金額 ${arith.printed}。差 ${arith.diff}円（許容±${tolerance}円）`,
        ...(arith.expected != null ? { expected: arith.expected } : {}),
        ...(arith.printed != null ? { actual: arith.printed } : {}),
        ...(row.cellBox.amount ? { box: row.cellBox.amount } : {}),
      });
    }

    // (4) API が立てたフラグ。必ず decideFlag を通す（降ろす判断をバイパスする経路を作らない）
    for (const [field, reasons] of Object.entries(row.cellReasons)) {
      for (const reason of reasons) {
        const decision = decideFlag(reason, ctx);
        if (decision.action === "demote") continue;
        // 制約違反（宣言由来）は block、エンジン推論は warn。
        // 宣言由来の reason は「読めなかった」ではなく「こちらの宣言に反した」という意味なので扱いを分ける。
        // 実測: pattern_mismatch / out_of_range でも normalized は正常値を返す（fixtures/resp-control.json）。
        // verified は v82（2026-08-20）以降 review の判定になり、フラグが立てば宣言由来でも false
        // （fixtures/resp-conventional-token.json: type_mismatch で verified: false）。
        // v81 以前の fixtures では flagged でも verified: true のまま。
        // 判定に verified を使わないのは版数の都合ではなく D3 の設計判断（normalized.error の種別が分からない）で、
        // 版数に関わらずここでは verified を見ない。
        issues.push({
          code: "api_flag",
          level: "field",
          severity: DECLARED_REASONS.has(reason) ? "block" : "warn",
          path: `items[${row.index}].${field}`,
          message: `API が ${field} に「${reason}」を立てました`,
          apiReasons: [reason],
        });
      }
    }

    // (5) 突合の結果
    const matchIssues = match.rowIssues.get(row.index) ?? [];
    issues.push(...matchIssues);

    if (isExcluded) excluded.add(row.index);
    if (rowKind === "discount" || rowKind === "shipping") sumExcluded.add(row.index);

    const matchedOrder = match.matched.get(row.index);
    const hasBlock = issues.some((i) => i.severity === "block");
    const state = isExcluded ? "excluded" : hasBlock ? "ng" : "ok";

    let matchLabel: string;
    if (isExcluded) matchLabel = "対象外";
    else if (!orderNoTrusted) matchLabel = "判定不能";
    else if (!matchedOrder) matchLabel = "不一致";
    else if (matchIssues.some((i) => i.severity === "block")) matchLabel = "不一致";
    else if (matchIssues.length > 0) matchLabel = "一致（警告あり）";
    else matchLabel = "一致";

    rows.push({
      index: row.index,
      state,
      ...(row.norm.code ?? row.values.code ? { code: row.norm.code ?? row.values.code } : {}),
      ...(row.values.name ? { name: row.values.name } : {}),
      ...(row.norm.qty != null ? { qty: row.norm.qty } : {}),
      ...(row.norm.unit_price != null ? { unit_price: row.norm.unit_price } : {}),
      ...(row.norm.amount != null ? { amount: row.norm.amount } : {}),
      ...(arith.expected != null ? { expectedAmount: arith.expected } : {}),
      matchLabel,
      issues,
      matched: matchedOrder ?? null,
    });
  }

  /* ---- 伝票の検算 ---- */
  const slipArith = checkSlip(slip.items, sumExcluded, slip.header.subtotal, tolerance);
  const arith = {
    rowSum: slipArith.rowSum,
    printedSubtotal: slipArith.printedSubtotal,
    diff: slipArith.diff,
    tolerance: slipArith.tolerance,
    taxPrinted: slip.header.tax ?? null,
    taxExpected: slipArith.taxExpected,
  };

  if (slipArith.ok === false) {
    slipIssues.push({
      code: "slip_subtotal_mismatch",
      level: "slip",
      severity: "block",
      path: "subtotal",
      message: `明細合計 ${slipArith.rowSum} に対し印字小計 ${slipArith.printedSubtotal}。差 ${slipArith.diff}円（許容±${tolerance}円）`,
      ...(slipArith.rowSum != null ? { actual: slipArith.rowSum } : {}),
      ...(slipArith.printedSubtotal != null ? { expected: slipArith.printedSubtotal } : {}),
    });
  } else if (slipArith.ok === null) {
    slipIssues.push({
      code: "slip_subtotal_missing",
      level: "slip",
      severity: "block",
      path: "subtotal",
      message:
        "明細合計または印字小計が取得できず、伝票の検算ができませんでした",
    });
  }

  /* ---- 伝票NGの伝播 ----
   * 小計が合わない・取れない・発注番号が信頼できないときは、どの行が原因か特定できない。
   * 行ごとの合否を出す根拠が無いので、全行を要確認へ送り登録は0行にする。
   * 人間が紙を前にしてやる判断と同じ形にしてある。 */
  const slipState: "ok" | "ng" = slipIssues.some((i) => i.severity === "block") ? "ng" : "ok";

  const register: RowVerdict[] = [];
  const review: RowVerdict[] = [];
  for (const r of rows) {
    if (r.state === "excluded") continue; // 対象外は検算スキップ。要確認にも上げない
    if (slipState === "ng" || r.state === "ng") review.push(r);
    else register.push(r);
  }

  return {
    runId,
    slipState,
    arith,
    rows,
    slipIssues,
    register,
    review,
    health: {
      declared: slip.counters.declared,
      returned: slip.counters.returned,
      boxed: slip.counters.boxed,
      verified: slip.counters.verified,
      flaggedCount: slip.flagged.length,
      notesCount: slip.notes.length,
    },
  };
}
