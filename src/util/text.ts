import type { Box } from "../types";

/**
 * 突合キーを作る。NFKC正規化 → 空白除去 の2段。
 *
 * なぜ必要か:
 * space ocr の仕様は values を "always returns the text as PRINTED" と明記しているが、
 * 実物は整形されて返る。fixtures/resp-p1-digital.json での実測では品名5件中4件が印字と不一致だった。
 *
 *   紙面 `樹脂キャスター 60mm（4個入）`  → API `樹脂キャスター 60mm (4個入)`   全角括弧が半角化
 *   紙面 `防振ゴムパッド 角型`            → API `防振ゴムパッド角型`             スペースが消失
 *
 * しかもこの4件はすべて verified: true / match_ratio: 1.0 で、review.flagged にも上がらない。
 * API は「正しく読めた」と主張する。したがって素の文字列一致で突合すると
 * ハッピーパスでも 4/5 が外れる。
 *
 * items[].name は制約もスカラー型も無い string なので normalized が生えない。
 * つまりこの正規化は API 側には任せられず、自前で持つしかない。
 * 上の2段で実測5件すべてが発注マスタと一致することを確認済み。
 */
export function normKey(s: string | null | undefined): string {
  if (s == null) return "";
  return s.normalize("NFKC").replace(/[\s　]/g, "");
}

/**
 * 表示用に改行を畳む。
 * 店名などに改行が入って返ることがある（実測: "KINSHO\n布施店"）。
 * 表示と突合の両方で前処理が要る。
 */
export function flattenLines(s: string | null | undefined): string {
  if (s == null) return "";
  return s.replace(/\s*\n\s*/g, " ").trim();
}

/**
 * 0〜1000 の正規化座標をピクセルに戻す。
 * 基準は必ず data.image を使う。これは「送った画像の寸法」ではなく
 * 「API が実際に読み取った寸法」で、サーバー側で長辺4000pxに縮小されると送信サイズと変わる。
 *
 * まだ呼び出し元が無い。原本写真に枠を重ねる確認画面はこの次の工程で作る。
 * 応答（box と data.image）は /api/ocr のレスポンスにそのまま含めてあるので、
 * サーバ側を触らずにフロントだけで足せる。
 */
export function boxToPx(
  box: Box,
  image: { width: number; height: number },
): { x: number; y: number; w: number; h: number } {
  const x = (box.xmin / 1000) * image.width;
  const y = (box.ymin / 1000) * image.height;
  const w = ((box.xmax - box.xmin) / 1000) * image.width;
  const h = ((box.ymax - box.ymin) / 1000) * image.height;
  return { x, y, w, h };
}

/** 金額の表示用整形 */
export function yen(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toLocaleString("ja-JP");
}
