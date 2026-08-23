import type { ItemField, Slip, Verdict } from "./types";
import { boxToPx, normKey } from "./util/text";

/**
 * 確認画面の判定枠（オーバーレイ）に必要なデータを、検算に使ったのと同じ slip / verdict から組む。
 *
 * 設計上の決定:
 *  - 枠は明細の「行単位」（cells["items[N]"] の box）。値の位置ではなく判定結果を示す
 *  - 3状態（登録可 / 要確認 / 対象外）は RowVerdict.state ではなく、verify が register / review の
 *    どちらに入れたかで決める。伝票レベルが NG だと state: "ok" の行も要確認に回るため
 *  - 座標系は data.image（Slip.image）。box は 0〜1000 の正規化値なので boxToPx でピクセルに直す。
 *    表示サイズへの変換はフロント側（割合で置く）
 *  - 座標が無い行・セルは推定しない。rowBox が無ければ box は null、セルは noboxFields に挙げるだけ
 *
 * この関数は fetch / env / crypto を触らない純関数。保存済み応答だけで検証できる。
 */

/** 明細の5列。extract.ts の定数は export されていないので、ここで同じ並びを持つ（表示順にも使う） */
const ITEM_FIELDS: ItemField[] = ["code", "name", "qty", "unit_price", "amount"];

export type Disposition = "register" | "review" | "excluded";

export interface OverlayRow {
  /** items[N] の N */
  index: number;
  disposition: Disposition;
  /** data.image 座標系のピクセル。行の box が無ければ null（推定しない） */
  box: { x: number; y: number; w: number; h: number } | null;
  /** 値はあるが座標が無いセル（画像には描かず、表に「座標なし」と出す） */
  noboxFields: ItemField[];
  /** cells[path].evidence.printed_text（OCR パスが読んだ字形）。あるものだけ */
  printed: Partial<Record<ItemField, string>>;
  /** values と printed_text が normKey で比べて食い違うセル */
  mismatchFields: ItemField[];
}

export interface OverlayData {
  image: { width: number; height: number };
  rows: OverlayRow[];
}

export function buildOverlay(slip: Slip, v: Verdict): OverlayData {
  const registerIdx = new Set(v.register.map((r) => r.index));
  const reviewIdx = new Set(v.review.map((r) => r.index));

  // data.image を欠く応答（型に反するが保存済み JSON では起こり得る）では座標系が無いので枠は一切出さない
  const image = slip.image;
  const hasImage = !!(image && typeof image.width === "number" && typeof image.height === "number");

  // review.flagged の nobox（値は返ったが座標が取れなかったセル）。そのセルは cells に存在しない
  const noboxFlagged = new Map<number, Set<ItemField>>();
  for (const f of slip.flagged) {
    if (!f.reasons.includes("nobox")) continue;
    const m = /^items\[(\d+)\]\.(\w+)$/.exec(f.path);
    if (!m) continue;
    const field = (m[2] ?? "") as ItemField;
    if (!ITEM_FIELDS.includes(field)) continue;
    const idx = Number(m[1]);
    const set = noboxFlagged.get(idx) ?? new Set<ItemField>();
    set.add(field);
    noboxFlagged.set(idx, set);
  }

  const rows: OverlayRow[] = slip.items.map((item) => {
    const disposition: Disposition = registerIdx.has(item.index)
      ? "register"
      : reviewIdx.has(item.index)
        ? "review"
        : "excluded";

    const box = hasImage && item.rowBox ? boxToPx(item.rowBox, image) : null;

    const flagged = noboxFlagged.get(item.index);
    const noboxFields = ITEM_FIELDS.filter((f) => {
      const val = item.values[f];
      const hasValue = typeof val === "string" && val !== "";
      return (hasValue && !item.cellBox[f]) || (flagged?.has(f) ?? false);
    });

    const printed: Partial<Record<ItemField, string>> = {};
    const mismatchFields: ItemField[] = [];
    for (const f of ITEM_FIELDS) {
      const cell = slip.raw.data.cells[`items[${item.index}].${f}`];
      const p = cell?.evidence?.printed_text;
      if (typeof p !== "string") continue;
      printed[f] = p;
      const val = item.values[f];
      if (typeof val === "string" && val !== "" && normKey(val) !== normKey(p)) mismatchFields.push(f);
    }

    return { index: item.index, disposition, box, noboxFields, printed, mismatchFields };
  });

  return { image: hasImage ? image : { width: 0, height: 0 }, rows };
}
