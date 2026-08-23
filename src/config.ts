import type { Env } from "./types";

export interface Config {
  ocrEndpoint: string;
  ocrTimeoutMs: number;
  ocrMaxRetry: number;
  maxImageBytes: number;
  toleranceYen: number;
  ordersRange: string;
  registerRange: string;
  reviewRange: string;
}

/** wrangler.jsonc の vars は .dev.vars で上書きされると string になるので必ず数値化して使う */
function num(v: string | number | undefined, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(env: Env): Config {
  return {
    ocrEndpoint: env.OCR_ENDPOINT || "https://api.space-ocr.com/ocr/fields",
    ocrTimeoutMs: num(env.OCR_TIMEOUT_MS, 60000),
    ocrMaxRetry: num(env.OCR_MAX_RETRY, 1),
    maxImageBytes: num(env.MAX_IMAGE_BYTES, 20_000_000),
    toleranceYen: num(env.TOLERANCE_YEN, 1),
    ordersRange: env.ORDERS_RANGE || "'発注データ'!A2:F",
    registerRange: env.REGISTER_RANGE || "'登録'!A1",
    reviewRange: env.REVIEW_RANGE || "'要確認'!A1",
  };
}

/** 秘密が揃っているかを起動時ではなくリクエスト時に確かめる（Workers に起動フックが無いため） */
export function requireSecrets(env: Env, need: ("ocr" | "sheets")[]): string | null {
  if (need.includes("ocr") && !env.SPACE_OCR_API_KEY) {
    return "SPACE_OCR_API_KEY が設定されていません（.dev.vars または wrangler secret）";
  }
  if (need.includes("sheets")) {
    if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) {
      return "GOOGLE_SERVICE_ACCOUNT_JSON が設定されていません";
    }
    if (!env.GOOGLE_SHEET_ID || env.GOOGLE_SHEET_ID.startsWith("REPLACE_WITH")) {
      return "GOOGLE_SHEET_ID が設定されていません（スプレッドシートを作成してIDを .dev.vars に入れてください）";
    }
  }
  return null;
}
