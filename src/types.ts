/**
 * space ocr /ocr/fields の応答型と、納品書ドメインの型。
 *
 * この型定義は「仕様書」ではなく「実物の応答」に合わせてある。
 * 根拠は fixtures/resp-p1-digital.json（32項目全通過）と
 * fixtures/resp-control.json（flagged 5経路・notes 2件）。いずれもエンジン v81 以前の応答。
 * v82/v83（2026-08-20〜21）で増えた evidence のキーと verified の意味変更は
 * fixtures/resp-conventional-token.json（text_match / printed_text / verified: false の実例）を根拠にした。
 *
 * OpenAPI の 200 応答スキーマは空 `{}` なので、応答の骨格は仕様書から一切読めない。
 * したがってここが唯一の型の出所であり、fixtures を差し替えたら型も見直す必要がある。
 */

/* ============================================================
 * transport 層: space ocr の応答をそのまま写した型
 * ============================================================ */

/** 座標は 0〜1000 の正規化値。ピクセルに戻すには data.image の実寸を掛ける */
export interface Box {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
}

export interface Point {
  x: number;
  y: number;
}

export type Quad = Point[];

export interface Evidence {
  /** 実測値は "token_id" と "vision_symbol_match"。他に何が来るか仕様に記載が無いので enum にしない */
  source: string;
  match_ratio: number;
  /** 行コンテナ（items[0] など）には付かない */
  ocr_confidence?: number;
  /**
   * v82（2026-08-20）で追加。それまで verified が担っていた文字照合の結果がここに移った。
   * v81 以前の応答（fixtures/resp-p1-digital.json など）と行コンテナには無いので optional。
   */
  text_match?: boolean;
  /**
   * v83（2026-08-21）で追加。OCR パスが座標の下で読んだ字形（values はモデルの読み）。
   * 空白は再構築されないので、比較するときは空白を無視する。
   * 行コンテナと v82 以前の応答には無いので optional。changelog は「マッチしなかった（box なし）ときも無い」と言うが、
   * 実測では座標が取れなかった項目はセルごと cells に現れず、review.flagged に nobox として上がる
   * （fixtures/resp-photo-p1-noexif.json）。
   */
  printed_text?: string;
}

/**
 * cells[path].normalized。data.normalized とは別物。
 * 成功時 {value, type, method} / 失敗時 {value: null, error, type, method}。
 */
export type CellNormalized =
  | { value: string | number; type: string; method: string; error?: undefined }
  | { value: null; error: string; type: string; method: string };

export interface Cell {
  box: Box;
  quad: Quad;
  /**
   * v82（2026-08-20）以降は review の判定。フラグが立てば false（pattern_mismatch など宣言由来の reason も含む）、
   * 検査が走って何も立たなければ true、検査対象外の単位（行コンテナ items[0] など。原文は table containers と row unions）は null。
   * v81 以前は文字照合の結果で、フラグが立っていても true になり得た（fixtures/resp-control.json）。
   * verified は判定に単独で使わない（docs/space-ocr-findings-day1.md D3）。文字照合は evidence.text_match に移った。
   */
  verified: boolean | null;
  /** reasons は複数形。単数形 reason を前提にしたコードは無音で失敗する */
  review: { reasons: string[] } | null;
  evidence: Evidence;
  /** 制約もスカラー型も無い string（vendor / items[].name）には生えない */
  normalized?: CellNormalized;
}

export interface ReviewNote {
  path: string;
  /** 実測値は "label_unresolved" と "type_coerced"。仕様に一覧が無いので enum にしない */
  issue: string;
  description: string;
  declared_type?: string;
  applied_type?: string;
}

export interface ReviewBlock {
  unit: string;
  /**
   * 宣言数ではなく「解決できた葉の数 ＋ required で欠落した宣言数」。
   * required を付けていないフィールドの取りこぼしはここに現れないので、
   * declared vs returned の比較では欠落を検出できない。
   */
  declared: number;
  returned: number;
  boxed: number;
  /**
   * v82 以降は「review を通過した単位の数」。フラグのある文書では returned より小さくなる
   * （fixtures/resp-conventional-token.json: returned 16 / verified 15、flagged 1件）。
   * v81 以前は文字照合が通った数で、フラグが立っていても returned から減らなかった
   * （fixtures/resp-control.json: flagged 7件でも verified は returned と同じ 8）。
   * 例外: セル単位を返さない設定（include_elements / include_blocks off）では v82 以降も文字照合の集計に戻る（changelog 原文）。
   */
  verified: number;
  flagged: { path: string; reasons: string[] }[];
  by_reason: Record<string, number>;
  /**
   * 中身があるときだけ生えるキー。
   * label_unresolved と type_coerced は flagged にも by_reason にも出ず、ここにしか出ない。
   * 必ず `?? []` で受ける。
   */
  notes?: ReviewNote[];
}

/** values / normalized は同じ形の疎ツリー */
export type SparseNode =
  | string
  | number
  | boolean
  | null
  | SparseNode[]
  | { [key: string]: SparseNode };

export interface OcrData {
  values: SparseNode;
  cells: Record<string, Cell>;
  review: ReviewBlock;
  /** 宣言にスカラー型も制約付き string も1つも無ければ生えない */
  normalized?: SparseNode;
  /** 送信した画像の実寸。座標復元に使う */
  image: { width: number; height: number };
}

export interface OcrSuccess {
  status: "success";
  data: OcrData;
  message: string | null;
}

/** 全ステータス共通のエラー封筒。error.code に enum は仕様から得られないので string のまま */
export interface OcrErrorEnvelope {
  error: { code: string; message: string; requestId: string };
  details?: unknown;
}

/* ============================================================
 * 納品書ドメイン: 応答を業務の形に射影した型
 * ============================================================ */

export type ItemField = "code" | "name" | "qty" | "unit_price" | "amount";

export interface SlipItemValues {
  code?: string;
  name?: string;
  qty?: string;
  unit_price?: string;
  amount?: string;
}

export interface SlipItemNormalized {
  code?: string | null;
  qty?: number | null;
  unit_price?: number | null;
  amount?: number | null;
}

/** 明細1行 = 値 ＋ 座標 ＋ review状態 */
export interface LineItem {
  /** items[N] の N */
  index: number;
  rowPath: string;
  /** cells["items[0]"].box。行全体を囲む枠がそのまま来るので、セル枠の合成が不要 */
  rowBox?: Box;
  values: SlipItemValues;
  norm: SlipItemNormalized;
  cellBox: Partial<Record<ItemField, Box>>;
  cellReasons: Partial<Record<ItemField, string[]>>;
  /** cells[path].normalized.error */
  cellErrors: Partial<Record<ItemField, string>>;
  /**
   * 数値4項目（code/qty/unit_price/amount）のうち normalized の値が取れなかった列。
   * review.declared では欠落を検出できないので、これが自前の欠落検出になる。
   */
  missingNormalized: ItemField[];
}

export interface SlipHeader {
  vendor?: string;
  slip_no?: string;
  order_no?: string;
  /** normalized の ISO 表記（例: "2026-08-17"） */
  issue_date?: string;
  /** values の印字どおり（例: "令和8年8月17日"） */
  issue_date_printed?: string;
  subtotal?: number;
  tax?: number;
  total?: number;
  boxes: Record<string, Box>;
  reasons: Record<string, string[]>;
  errors: Record<string, string>;
}

export interface Slip {
  /**
   * 応答を丸ごと保持する。
   * 同じ画像でも読み直すと値の表記と座標が動くため、検算結果と座標は同一応答から取らないと
   * オーバーレイの枠が本文とずれる。
   */
  raw: OcrSuccess;
  image: { width: number; height: number };
  header: SlipHeader;
  items: LineItem[];
  /** review.notes ?? [] をここで1度だけ吸収する。以降の層は Slip.notes しか見ない */
  notes: ReviewNote[];
  flagged: { path: string; reasons: string[] }[];
  counters: { declared: number; returned: number; boxed: number; verified: number };
}

/* ============================================================
 * 判定
 * ============================================================ */

export type RowState = "ok" | "ng" | "excluded";
export type IssueLevel = "field" | "row" | "slip" | "declaration";

export type IssueCode =
  | "row_amount_mismatch"
  | "slip_subtotal_mismatch"
  | "slip_subtotal_missing"
  | "cell_missing"
  | "normalize_failed"
  | "normalize_unknown_error"
  | "api_flag"
  | "declaration_inert"
  | "order_no_untrusted"
  | "unknown_code"
  | "undelivered"
  | "qty_mismatch"
  | "unit_price_mismatch"
  | "name_mismatch"
  | "duplicate_code";

export interface Issue {
  code: IssueCode;
  level: IssueLevel;
  /** 日本語。そのまま「要確認」シートに書く */
  message: string;
  /** cells のキー。後日オーバーレイの参照に使う */
  path?: string;
  box?: Box;
  /** API の生 reason。未知の語彙も落とさずに残す */
  apiReasons?: string[];
  expected?: string | number;
  actual?: string | number;
  /** block は登録を止める。warn は止めない */
  severity: "block" | "warn";
}

export interface RowVerdict {
  index: number;
  state: RowState;
  code?: string;
  name?: string;
  qty?: number;
  unit_price?: number;
  amount?: number;
  expectedAmount?: number;
  /** 突合結果の表示用ラベル（一致 / 不一致 / 対象外 / 判定不能） */
  matchLabel: string;
  issues: Issue[];
  matched?: { qty: number; unit_price: number; name: string } | null;
}

export interface ArithSummary {
  rowSum: number | null;
  printedSubtotal: number | null;
  diff: number | null;
  tolerance: number;
  /** 税は判定に使わない。表示専用 */
  taxPrinted: number | null;
  taxExpected: number | null;
}

export interface Verdict {
  runId: string;
  slipState: "ok" | "ng";
  arith: ArithSummary;
  rows: RowVerdict[];
  slipIssues: Issue[];
  /** 登録タブへ送る行 */
  register: RowVerdict[];
  /** 要確認タブへ送る行 */
  review: RowVerdict[];
  health: {
    declared: number;
    returned: number;
    boxed: number;
    verified: number;
    flaggedCount: number;
    notesCount: number;
  };
}

/* ============================================================
 * Env
 * ============================================================ */

export interface Env {
  // secrets: ローカルは .dev.vars / 本番は wrangler secret put
  SPACE_OCR_API_KEY: string;
  GOOGLE_SERVICE_ACCOUNT_JSON: string;
  GOOGLE_SHEET_ID: string;
  // vars: wrangler.jsonc。.dev.vars で上書きされると string になるので config で Number() を通す
  OCR_ENDPOINT: string;
  OCR_TIMEOUT_MS: string | number;
  OCR_MAX_RETRY: string | number;
  MAX_IMAGE_BYTES: string | number;
  TOLERANCE_YEN: string | number;
  ORDERS_RANGE: string;
  REGISTER_RANGE: string;
  REVIEW_RANGE: string;
}
