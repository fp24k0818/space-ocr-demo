import type { Box, Slip, Verdict } from "../types";
import { flattenLines } from "../util/text";

/**
 * Verdict をスプレッドシートの行に写す。列順の唯一の出所をこのファイルに閉じる。
 * ヘッダ定数と行生成が同じファイルに並んでいるので、列を足すときにズレない。
 */

export const REGISTER_HEADER = [
  "登録日時",
  "run_id",
  "納品書番号",
  "発注番号",
  "発行日",
  "発行日（印字）",
  "納品元",
  "行番号",
  "商品コード",
  "品名",
  "数量",
  "単価",
  "金額",
  "行検算",
  "発注数量",
  "発注単価",
  "突合",
  "明細合計",
  "印字小計",
  "差額",
  "警告",
] as const;

export const REVIEW_HEADER = [
  "登録日時",
  "run_id",
  "納品書番号",
  "発注番号",
  "段階",
  "行番号",
  "商品コード",
  "品名",
  "数量",
  "単価",
  "金額",
  "理由コード",
  "理由",
  "参照パス",
  "box",
  "API reasons",
  "判定",
] as const;

const boxStr = (b: Box | undefined): string =>
  b ? `${b.xmin},${b.ymin},${b.xmax},${b.ymax}` : "";

/** 値が無いセルは空文字で埋める（0 と混同させない） */
const cell = (v: string | number | null | undefined): string | number =>
  v == null ? "" : v;

export function toRegisterRows(
  v: Verdict,
  slip: Slip,
  at: string,
): (string | number)[][] {
  const h = slip.header;
  return v.register.map((r) => {
    const warns = r.issues
      .filter((i) => i.severity === "warn")
      .map((i) => i.message)
      .join(" / ");
    return [
      at,
      v.runId,
      cell(h.slip_no),
      cell(h.order_no),
      cell(h.issue_date),
      cell(h.issue_date_printed),
      flattenLines(h.vendor),
      r.index + 1,
      cell(r.code),
      cell(r.name),
      cell(r.qty),
      cell(r.unit_price),
      cell(r.amount),
      cell(r.expectedAmount),
      cell(r.matched?.qty),
      cell(r.matched?.unit_price),
      r.matchLabel,
      cell(v.arith.rowSum),
      cell(v.arith.printedSubtotal),
      cell(v.arith.diff),
      warns,
    ];
  });
}

const LEVEL_LABEL: Record<string, string> = {
  field: "項目",
  row: "行",
  slip: "伝票",
  declaration: "宣言",
};

export function toReviewRows(
  v: Verdict,
  slip: Slip,
  at: string,
): (string | number)[][] {
  const h = slip.header;
  const out: (string | number)[][] = [];

  // 行レベル: 1行につき issue ごとに1行出す（原因を1件ずつ潰せる形にする）
  for (const r of v.review) {
    for (const i of r.issues) {
      out.push([
        at,
        v.runId,
        cell(h.slip_no),
        cell(h.order_no),
        LEVEL_LABEL[i.level] ?? i.level,
        r.index + 1,
        cell(r.code),
        cell(r.name),
        cell(r.qty),
        cell(r.unit_price),
        cell(r.amount),
        i.code,
        i.message,
        cell(i.path),
        boxStr(i.box),
        (i.apiReasons ?? []).join("|"),
        i.severity === "block" ? "要確認" : "警告",
      ]);
    }
    // 伝票NGの伝播で要確認に落ちた行は、行自体に issue が無いことがある
    if (r.issues.length === 0) {
      out.push([
        at,
        v.runId,
        cell(h.slip_no),
        cell(h.order_no),
        "行",
        r.index + 1,
        cell(r.code),
        cell(r.name),
        cell(r.qty),
        cell(r.unit_price),
        cell(r.amount),
        "slip_ng_propagated",
        "伝票レベルの問題があるため、この行だけを登録可と判断できませんでした",
        "",
        "",
        "",
        "要確認",
      ]);
    }
  }

  // 伝票・宣言レベル
  for (const i of v.slipIssues) {
    out.push([
      at,
      v.runId,
      cell(h.slip_no),
      cell(h.order_no),
      LEVEL_LABEL[i.level] ?? i.level,
      "",
      "",
      "",
      "",
      "",
      "",
      i.code,
      i.message,
      cell(i.path),
      boxStr(i.box),
      (i.apiReasons ?? []).join("|"),
      i.severity === "block" ? "要確認" : "警告",
    ]);
  }

  return out;
}
