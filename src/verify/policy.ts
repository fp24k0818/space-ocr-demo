import type { Issue, LineItem } from "../types";

/**
 * normalized.error の語彙と、それを業務上どう扱うかの分類。
 *
 * 出所を正確に書き分けておく（ここを曖昧にすると設計の前提が崩れる）:
 *
 *  - not_numeric        実測で返った。samples/normalized-error.json にて
 *                       `{"value":null,"error":"not_numeric","type":"integer"}` と
 *                       `review.reasons:["type_mismatch"]` が同時に立つことを確認済み。
 *  - not_an_integer     未実測。OpenAPI(scratch/openapi.json)にも記述が無い。
 *  - not_a_date         未実測。同上。
 *  - no_year            未実測。同上。
 *  - relative_date      未実測。同上。
 *  - conventional_token 実測で返った（2026-08-21）。fixtures/resp-conventional-token.json の
 *                       items[0].qty（印字「一式」/ qty に type: "integer" を宣言）が
 *                       `{"value":null,"error":"conventional_token","type":"integer"}` と
 *                       `review.reasons:["type_mismatch"]` / `verified: false` を同時に返す。
 *                       「一式」を検算対象外に落とす分岐は、この実測に乗っている。
 *
 * 未実測の4語（not_an_integer / not_a_date / no_year / relative_date）は
 * 引き継ぎ資料がベンダーの別文書から書き起こした語彙で、
 * /ocr/fields の機械可読仕様には裏付けが無い。
 * それでも分類だけ用意しておくのは、来たときに安全に扱えるようにするため。
 * 「実在を確認できていない語彙に依存した判定を本番の分岐にはしない」というのが方針で、
 * conventional_token は 2026-08-21 の1コールでこの条件を満たしたので分岐に使っている。
 */
export const KNOWN_NORMALIZE_ERRORS = {
  not_numeric: { class: "misread" },
  not_an_integer: { class: "misread" },
  not_a_date: { class: "misread" },
  no_year: { class: "business" },
  relative_date: { class: "business" },
  conventional_token: { class: "conventional" },
} as const satisfies Record<string, { class: "misread" | "business" | "conventional" }>;

export type ErrorClass = "misread" | "business" | "conventional" | "unknown";

export function classifyNormalizeError(code: string): ErrorClass {
  const hit = (KNOWN_NORMALIZE_ERRORS as Record<string, { class: ErrorClass } | undefined>)[code];
  return hit ? hit.class : "unknown";
}

/** 明細行の種類。値引き行・送料行は積み上げから除外する必要がある */
export type RowKind = "normal" | "discount" | "shipping" | "conventional";

/**
 * 値引き行・送料行・「一式」行の識別。
 *
 * 今日は常に "normal" を返すスタブ。
 * 使うダミー納品書（パターン1）に値引き・送料・一式が1行も無いため、
 * 判定の分岐を書いても空振りするだけで検証できない。
 * 実データを撮ってから、この関数だけを埋める。
 *
 * ここを1関数に閉じておくのが今日の設計上の要点で、
 * 後日パターン2（値引き・送料）とパターン3（一式）を足すときの変更点はこの関数と
 * decideFlag の2つだけになる。
 */
export function classifyRow(_row: LineItem): RowKind {
  return "normal";
}

export interface RowContext {
  row: LineItem;
  rowKind: RowKind;
  slipHasSubtotal: boolean;
}

export interface FlagDecision {
  action: "keep" | "demote";
  policy: string;
  note: string;
}

/**
 * API が立てたフラグを業務層で降ろすかどうかを決める、唯一の場所。
 *
 * なぜこの関数が必要か:
 * 「一式」は書類として正しい印字なので、誤読と同じ棚に落としてはいけない。
 * 数量に type: "integer" を宣言している以上、「一式」は必ず正規化に失敗し
 * review.reasons に type_mismatch が立つ（実測: fixtures/resp-conventional-token.json の
 * items[0].qty で conventional_token + type_mismatch が同時に立つことを 2026-08-21 に確認済み）。
 * つまり review.flagged を素朴に「要確認」へ流す実装は、正しい書類を誤読と同じ扱いにする。
 *
 * 引き継ぎ資料が「設計の核」と呼んだ3行目は、この関数として実装上の必須要件になった。
 *
 * 今日の実装は「conventional 以外は全部 keep」。
 * DEMOTE_RULES が空なので実質すべて keep だが、verify/index.ts は必ずこの関数を通してから
 * issue を積む（バイパス経路を作らない）。ここが後日の唯一の変更点になる。
 */
export function decideFlag(reason: string, ctx: RowContext): FlagDecision {
  if (ctx.rowKind === "conventional") {
    return {
      action: "demote",
      policy: "conventional-row",
      note: `慣用表記の行なので API のフラグ「${reason}」を降ろしました`,
    };
  }
  return { action: "keep", policy: "default-keep", note: "" };
}

/**
 * 未知の normalized.error が来たときの扱いを1箇所に固定する。
 *
 * 未知の語彙を黙って「対象外」に落とす経路は作らない。それが一番危ない設計になる
 * （書類として正しいのか誤読なのか判断できないものを、判断せずに通してしまう）。
 * 安全側に倒して要確認へ回し、生の error 文字列を理由文に必ず残す。
 */
export function issueForUnknownError(path: string, code: string): Issue {
  return {
    code: "normalize_unknown_error",
    level: "field",
    severity: "block",
    path,
    message: `未知の正規化エラー "${code}" を検出しました。判断できないため安全側で要確認に回しました`,
  };
}
