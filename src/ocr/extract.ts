import type {
  Box,
  Cell,
  ItemField,
  LineItem,
  OcrSuccess,
  ReviewNote,
  Slip,
  SlipHeader,
  SlipItemNormalized,
  SlipItemValues,
} from "../types";

const ITEM_FIELDS: readonly ItemField[] = ["code", "name", "qty", "unit_price", "amount"];
/** 検算と突合に数値が必要な列。name は文字列なので含めない */
const ITEM_NUMERIC_FIELDS: readonly ItemField[] = ["code", "qty", "unit_price", "amount"];

/**
 * cells のキーを解析する。
 * 実測のパス表記はブラケット記法で、先頭は宣言した配列名がそのまま来る。
 *   "items[3].qty" → 明細3行目の qty 列
 *   "items[3]"     → 明細3行目の行コンテナ（行全体を囲む box が付く）
 *   "slip_no"      → トップレベル
 *
 * 注意: rows[] のようなラッパーは存在しない。API の予約語ではなく、宣言した配列名が使われる。
 */
export function parseCellPath(
  path: string,
):
  | { kind: "item"; array: string; index: number; field: ItemField }
  | { kind: "itemRow"; array: string; index: number }
  | { kind: "top"; field: string }
  | { kind: "unknown" } {
  const withField = /^([A-Za-z_][\w]*)\[(\d+)\]\.([\w]+)$/.exec(path);
  if (withField) {
    const array = withField[1] as string;
    const index = Number(withField[2]);
    const field = withField[3] as string;
    if ((ITEM_FIELDS as readonly string[]).includes(field)) {
      return { kind: "item", array, index, field: field as ItemField };
    }
    return { kind: "unknown" };
  }
  const rowOnly = /^([A-Za-z_][\w]*)\[(\d+)\]$/.exec(path);
  if (rowOnly) {
    return { kind: "itemRow", array: rowOnly[1] as string, index: Number(rowOnly[2]) };
  }
  if (/^[A-Za-z_][\w]*$/.test(path)) return { kind: "top", field: path };
  return { kind: "unknown" };
}

/**
 * review.flagged と cells[*].review.reasons の和集合をパス別に索引化する。
 * どちらに出るかに依存しないため。
 * 実測では制約違反は両方に出るが、片方にしか出ない reason があっても取りこぼさない。
 */
export function buildReasonIndex(raw: OcrSuccess): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const push = (path: string, reasons: string[] | undefined) => {
    if (!reasons || reasons.length === 0) return;
    const cur = index.get(path) ?? [];
    for (const r of reasons) if (!cur.includes(r)) cur.push(r);
    index.set(path, cur);
  };
  for (const f of raw.data.review.flagged) push(f.path, f.reasons);
  for (const [path, cell] of Object.entries(raw.data.cells)) push(path, cell.review?.reasons);
  return index;
}

/* ---------- 疎ツリーからの安全な取り出し ---------- */

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}
function asArray(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}
function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
/** normalized の葉。値が無い(undefined)と解釈失敗(null)を区別して返す */
function asNumberOrNull(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return undefined;
}
function asStringOrNull(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v === "string") return v;
  return undefined;
}

/**
 * 応答を納品書ドメインに射影する。
 *
 * 設計上の決め: 数値は cells[].normalized / data.normalized だけを真とする。
 * values の "¥99,768" を自前パースするフォールバックは書かない。
 * 書くと「正規化に失敗した」という最重要の合図を自分で消してしまうため。
 * values は画面表示専用。
 */
/**
 * 注意: data.image は「送った画像の寸法」ではなく「API が実際に読み取った寸法」。
 * 大きな写真はサーバー内部で長辺4000pxに縮小されてから読まれるため、送信サイズと異なることがある。
 * 座標を復元するときは必ず data.image を基準にする。
 */
export function parseSlip(raw: OcrSuccess): Slip {
  const cells = raw.data.cells;
  const reasonIndex = buildReasonIndex(raw);
  const values = asRecord(raw.data.values) ?? {};
  const normalized = asRecord(raw.data.normalized) ?? {};

  const cellOf = (path: string): Cell | undefined => cells[path];
  const boxOf = (path: string): Box | undefined => cellOf(path)?.box;
  const errorOf = (path: string): string | undefined => {
    const n = cellOf(path)?.normalized;
    return n && n.value === null ? n.error : undefined;
  };

  /* ---- ヘッダ ---- */
  const header: SlipHeader = { boxes: {}, reasons: {}, errors: {} };
  const topFields = ["vendor", "slip_no", "order_no", "issue_date", "subtotal", "tax", "total"];
  for (const f of topFields) {
    const box = boxOf(f);
    if (box) header.boxes[f] = box;
    const reasons = reasonIndex.get(f);
    if (reasons) header.reasons[f] = reasons;
    const err = errorOf(f);
    if (err) header.errors[f] = err;
  }
  header.vendor = asString(values["vendor"]);
  header.slip_no = asStringOrNull(normalized["slip_no"]) ?? asString(values["slip_no"]) ?? undefined;
  header.order_no =
    asStringOrNull(normalized["order_no"]) ?? asString(values["order_no"]) ?? undefined;
  // 発行日は normalized が ISO（"2026-08-17"）、values が印字のまま（"令和8年8月17日"）。両方持つ
  header.issue_date = asStringOrNull(normalized["issue_date"]) ?? undefined;
  header.issue_date_printed = asString(values["issue_date"]);
  header.subtotal = asNumberOrNull(normalized["subtotal"]) ?? undefined;
  header.tax = asNumberOrNull(normalized["tax"]) ?? undefined;
  header.total = asNumberOrNull(normalized["total"]) ?? undefined;

  /* ---- 明細 ---- */
  const valueItems = asArray(values["items"]) ?? [];
  const normItems = asArray(normalized["items"]) ?? [];
  // 片方が短くても行を落とさないため、走査幅は両者の最大をとる。
  // cells 側にだけ行が現れるケースも拾う。
  let maxCellIndex = -1;
  for (const path of Object.keys(cells)) {
    const p = parseCellPath(path);
    if ((p.kind === "item" || p.kind === "itemRow") && p.array === "items") {
      if (p.index > maxCellIndex) maxCellIndex = p.index;
    }
  }
  const itemCount = Math.max(valueItems.length, normItems.length, maxCellIndex + 1);

  const items: LineItem[] = [];
  for (let i = 0; i < itemCount; i++) {
    const v = asRecord(valueItems[i]) ?? {};
    const n = asRecord(normItems[i]) ?? {};

    const itemValues: SlipItemValues = {
      code: asString(v["code"]),
      name: asString(v["name"]),
      qty: asString(v["qty"]),
      unit_price: asString(v["unit_price"]),
      amount: asString(v["amount"]),
    };
    const itemNorm: SlipItemNormalized = {
      code: asStringOrNull(n["code"]),
      qty: asNumberOrNull(n["qty"]),
      unit_price: asNumberOrNull(n["unit_price"]),
      amount: asNumberOrNull(n["amount"]),
    };

    const cellBox: Partial<Record<ItemField, Box>> = {};
    const cellReasons: Partial<Record<ItemField, string[]>> = {};
    const cellErrors: Partial<Record<ItemField, string>> = {};
    for (const f of ITEM_FIELDS) {
      const path = `items[${i}].${f}`;
      const box = boxOf(path);
      if (box) cellBox[f] = box;
      const reasons = reasonIndex.get(path);
      if (reasons) cellReasons[f] = reasons;
      const err = errorOf(path);
      if (err) cellErrors[f] = err;
    }

    // 行コンテナ items[i] は verified: null / normalized なし。値としては読まず box だけ取る。
    // 行全体を囲む枠がそのまま来るので、オーバーレイでセル枠を合成する必要がない。
    const rowBox = boxOf(`items[${i}]`);

    // 自前の欠落検出。review.declared は「解決できた葉の数」なので欠落の検出には使えない。
    const missingNormalized: ItemField[] = [];
    for (const f of ITEM_NUMERIC_FIELDS) {
      const val = itemNorm[f as keyof SlipItemNormalized];
      if (val === undefined || val === null) missingNormalized.push(f);
    }

    items.push({
      index: i,
      rowPath: `items[${i}]`,
      ...(rowBox ? { rowBox } : {}),
      values: itemValues,
      norm: itemNorm,
      cellBox,
      cellReasons,
      cellErrors,
      missingNormalized,
    });
  }

  // review.notes は「中身があるときだけ生えるキー」。
  // label_unresolved と type_coerced は flagged にも by_reason にも出ず、ここにしか出ない。
  // 見落とし防止のため、吸収はこの1箇所だけで行い、以降の層は Slip.notes しか見ない。
  const notes: ReviewNote[] = raw.data.review.notes ?? [];

  return {
    raw,
    image: raw.data.image,
    header,
    items,
    notes,
    flagged: raw.data.review.flagged,
    counters: {
      declared: raw.data.review.declared,
      returned: raw.data.review.returned,
      boxed: raw.data.review.boxed,
      verified: raw.data.review.verified,
    },
  };
}
