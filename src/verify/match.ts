import type { Issue, Slip } from "../types";
import { normKey } from "../util/text";

export interface OrderLine {
  order_no: string;
  code: string;
  name: string;
  qty: number;
  unit_price: number;
  memo: string;
}

/** ヘッダ行を落として OrderLine に変換する共通処理 */
function toLines(rows: string[][]): OrderLine[] {
  const out: OrderLine[] = [];
  for (const r of rows) {
    const order_no = (r[0] ?? "").trim();
    const code = (r[1] ?? "").trim();
    if (!order_no || !code) continue;
    if (order_no === "order_no") continue; // ヘッダ行
    out.push({
      order_no,
      code,
      name: (r[2] ?? "").trim(),
      qty: Number((r[3] ?? "").replace(/[,\s]/g, "")),
      unit_price: Number((r[4] ?? "").replace(/[,\s]/g, "")),
      memo: (r[5] ?? "").trim(),
    });
  }
  return out;
}

/** fixtures/orders-master.tsv 用（オフライン検証で使う） */
export function parseOrdersTsv(text: string): OrderLine[] {
  return toLines(
    text
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .map((l) => l.split("\t")),
  );
}

/** Sheets values.get の戻り（行の長さが不揃いなことがある）用 */
export function toOrderLines(values: string[][]): OrderLine[] {
  return toLines(values);
}

export interface MatchResult {
  rowIssues: Map<number, Issue[]>;
  slipIssues: Issue[];
  matched: Map<number, OrderLine>;
}

/**
 * 発注マスタとの突合。キーは order_no ＋ code の複合キー。
 *
 * 商品コードを主キーにしている理由:
 * 実測で ITM-xxx は9/9が完全一致し match_ratio も 1.0 だった。
 * 一方で品名は5件中4件が印字と違う形で返ってきている（API が整形する）。
 * 突合キーとして信頼できるのはコードだけ。
 *
 * 突合の許容差は 0（完全一致）にしてある。
 * 検算の ±1円は「丸め由来と誤読を分ける」ためだが、発注データとの差は丸め誤差ではなく
 * 業務上の差異（数量変更・単価改定）なので、1円でも許容すると本物の単価変更を見逃す。
 */
export function matchOrders(
  slip: Slip,
  orders: OrderLine[],
  orderNoTrusted: boolean,
): MatchResult {
  const rowIssues = new Map<number, Issue[]>();
  const slipIssues: Issue[] = [];
  const matched = new Map<number, OrderLine>();

  const add = (index: number, issue: Issue) => {
    const cur = rowIssues.get(index) ?? [];
    cur.push(issue);
    rowIssues.set(index, cur);
  };

  const orderNo = slip.header.order_no;

  // 引き当てキー自身が誤読なら、突合結果は「不一致」ではなく「無意味」。
  // 不一致として報告すると、キーの誤読を明細の誤りとして人間に見せてしまう。
  if (!orderNoTrusted || !orderNo) {
    slipIssues.push({
      code: "order_no_untrusted",
      level: "slip",
      severity: "block",
      path: "order_no",
      message:
        "発注番号が信頼できないため突合を実行しませんでした（引き当てキーが誤読だと突合結果自体が無意味になります）",
      ...(slip.header.reasons["order_no"] ? { apiReasons: slip.header.reasons["order_no"] } : {}),
    });
    return { rowIssues, slipIssues, matched };
  }

  const master = orders.filter((o) => o.order_no === orderNo);
  const byCode = new Map<string, OrderLine>();
  const byNormName = new Map<string, OrderLine>();
  for (const o of master) {
    byCode.set(o.code, o);
    byNormName.set(normKey(o.name), o);
  }

  const seenCodes = new Map<string, number>();
  const deliveredCodes = new Set<string>();

  for (const row of slip.items) {
    const code = row.norm.code ?? row.values.code;
    if (!code) {
      add(row.index, {
        code: "unknown_code",
        level: "row",
        severity: "block",
        path: `items[${row.index}].code`,
        message: "商品コードが読み取れなかったため突合できませんでした",
      });
      continue;
    }

    // 同一コードが複数行に出るのは実務ではありうる。行別に比較しつつ警告だけ残す
    const prev = seenCodes.get(code);
    if (prev !== undefined) {
      add(row.index, {
        code: "duplicate_code",
        level: "row",
        severity: "warn",
        path: `items[${row.index}].code`,
        message: `商品コード ${code} が ${prev + 1} 行目にも出ています`,
      });
    }
    seenCodes.set(code, row.index);

    let order = byCode.get(code);
    // コードに pattern_mismatch が立っている場合だけ、品名の正規化でフォールバック検索する。
    // 当たっても「コードが読めていない」事実は消さない
    if (!order && row.cellReasons.code?.includes("pattern_mismatch")) {
      const byName = byNormName.get(normKey(row.values.name));
      if (byName) {
        order = byName;
        add(row.index, {
          code: "unknown_code",
          level: "row",
          severity: "warn",
          path: `items[${row.index}].code`,
          message: `商品コード ${code} は発注データにありませんが、品名一致で ${byName.code} に引き当てました`,
          apiReasons: row.cellReasons.code,
        });
      }
    }

    if (!order) {
      add(row.index, {
        code: "unknown_code",
        level: "row",
        severity: "block",
        path: `items[${row.index}].code`,
        message: `発注 ${orderNo} に商品コード ${code} がありません`,
        actual: code,
      });
      continue;
    }

    matched.set(row.index, order);
    deliveredCodes.add(order.code);

    const qty = row.norm.qty;
    if (qty != null && qty !== order.qty) {
      add(row.index, {
        code: "qty_mismatch",
        level: "row",
        severity: "block",
        path: `items[${row.index}].qty`,
        message: `数量が発注と違います（発注 ${order.qty} / 納品 ${qty}）`,
        expected: order.qty,
        actual: qty,
      });
    }

    const unit = row.norm.unit_price;
    if (unit != null && unit !== order.unit_price) {
      add(row.index, {
        code: "unit_price_mismatch",
        level: "row",
        severity: "block",
        path: `items[${row.index}].unit_price`,
        message: `単価が発注と違います（発注 ${order.unit_price} / 納品 ${unit}）`,
        expected: order.unit_price,
        actual: unit,
      });
    }

    // 品名の不一致は warn にとどめる。
    // API が印字を整形して返す（全角括弧→半角・スペース欠落）ので、停止条件にすると偽陽性になる。
    // ただし品名に review:"off" を宣言している代償で、品名の異常は API 側から一切上がってこない。
    // ここを消すと品名の異常を検出する手段が1つも無くなるので、warn として必ず残す。
    const printedName = row.values.name;
    if (printedName && normKey(printedName) !== normKey(order.name)) {
      add(row.index, {
        code: "name_mismatch",
        level: "row",
        severity: "warn",
        path: `items[${row.index}].name`,
        message: `品名が発注と違います（発注「${order.name}」/ 納品「${printedName}」）`,
        expected: order.name,
        actual: printedName,
      });
    }
  }

  // 発注にあって納品書に無いコード。
  // 明細行が1行落ちても API 側には痕跡が残らない（declared は解決できた葉の数なので減らない）ため、
  // この差集合が行落ちを検出する唯一の手段になる。
  for (const o of master) {
    if (!deliveredCodes.has(o.code)) {
      slipIssues.push({
        code: "undelivered",
        level: "slip",
        severity: "block",
        message: `発注 ${orderNo} の ${o.code}（${o.name}）が納品書にありません`,
        expected: o.code,
      });
    }
  }

  return { rowIssues, slipIssues, matched };
}
