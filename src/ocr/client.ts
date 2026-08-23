import type { OcrErrorEnvelope, OcrSuccess } from "../types";

export interface OcrCallResult {
  ok: OcrSuccess;
  ms: number;
  attempts: number;
}

export type OcrErrorKind = "timeout" | "network" | "http" | "malformed";

export class OcrError extends Error {
  constructor(
    readonly kind: OcrErrorKind,
    readonly status: number | null,
    /** error.code。仕様に enum が無いので分岐の主軸には使わない */
    readonly code: string | null,
    readonly requestId: string | null,
    readonly detail: string | null,
    message: string,
  ) {
    super(message);
    this.name = "OcrError";
  }

  /** 502 / 504 は課金が自動返金される。再送してよい／集計に残す判断に使う */
  refunded(): boolean {
    return this.status === 502 || this.status === 504;
  }

  userMessage(): string {
    switch (this.kind) {
      case "timeout":
        return "OCRの応答が制限時間内に返りませんでした。もう一度お試しください。";
      case "network":
        return "OCRサービスに接続できませんでした。";
      case "malformed":
        return "OCRの応答を解釈できませんでした。";
      case "http":
        break;
    }
    // status で分岐する（error.code は enum が仕様から得られないため、表示にのみ使う）
    switch (this.status) {
      case 400:
        return "画像を読み取れませんでした。別の写真でお試しください。（この場合は課金されません）";
      case 401:
        return "APIキーが無効です。";
      case 402:
        return "スキャン残高が不足しています。";
      case 413:
        return "画像が大きすぎます。もう少し小さい画像でお試しください。";
      case 429:
        return "リクエストが多すぎます。少し待ってからお試しください。";
      case 502:
      case 504:
        return "OCRエンジン側でエラーが発生しました（この分の課金は自動返金されます）。";
      default:
        return `OCRの呼び出しに失敗しました（HTTP ${this.status ?? "?"}）。`;
    }
  }
}

/** 再送してよいのは、課金が返る／そもそも到達していないケースだけ */
function isRetryable(e: OcrError): boolean {
  return e.kind === "timeout" || e.kind === "network" || e.status === 502 || e.status === 504;
}

async function once(
  endpoint: string,
  apiKey: string,
  body: unknown,
  timeoutMs: number,
): Promise<OcrSuccess> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new OcrError("timeout", null, null, null, null, `OCR応答が ${timeoutMs}ms を超えました`);
    }
    throw new OcrError("network", null, null, null, null, "OCRサービスへの接続に失敗しました");
  }

  // 応答には常に X-Request-Id が入る。サポート連絡時に添える値なので成功時も残す
  const requestIdHeader = res.headers.get("X-Request-Id");
  if (requestIdHeader) console.log(`[ocr] X-Request-Id=${requestIdHeader}`);

  const text = await res.text();

  if (!res.ok) {
    let code: string | null = null;
    let requestId: string | null = null;
    let message = `HTTP ${res.status}`;
    try {
      const env = JSON.parse(text) as OcrErrorEnvelope;
      if (env.error) {
        code = env.error.code ?? null;
        requestId = env.error.requestId ?? null;
        message = env.error.message ?? message;
      }
    } catch {
      // エラー封筒がJSONでないこともある。本文の先頭だけ残す
    }
    throw new OcrError("http", res.status, code, requestId, text.slice(0, 500), message);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OcrError("malformed", res.status, null, null, text.slice(0, 500), "応答がJSONではありません");
  }

  // 応答の骨格だけ検証する。OpenAPI の 200 応答スキーマは空 {} なので、
  // 形の保証はここでしか得られない。
  // 注意: review.notes の不在はエラーではない（中身があるときだけ生えるキー）。
  const r = parsed as Partial<OcrSuccess>;
  if (
    r.status !== "success" ||
    !r.data ||
    r.data.values === undefined ||
    !r.data.cells ||
    !r.data.review ||
    !r.data.image
  ) {
    throw new OcrError(
      "malformed",
      res.status,
      null,
      null,
      text.slice(0, 500),
      "応答に想定した構造がありません（status / data.values / cells / review / image）",
    );
  }
  return parsed as OcrSuccess;
}

/**
 * POST /ocr/fields を呼ぶ。
 *
 * 1コール = 1スキャンの課金があるので、このプロジェクトでこの関数を呼ぶ箇所は
 * src/index.ts の /api/ocr ハンドラ1つだけに絞ってある（課金経路を1本にする）。
 *
 * imageType は OpenAPI の required 配列に入っていないが、無いと 400 になる（実測）。
 * 呼び出し側で必ず入れる。
 *
 * Idempotency-Key は今日は送らない。
 * ドキュメントには「同一キーの再送は 24h キャッシュされ、X-Idempotent-Replay: true で示されます」と
 * 明記されているので、二重課金を防ぐ手段としては使える。
 * ただしキーの決め方（画像のハッシュにするか、UIのセッション単位にするか）で
 * 「同じ画像の再読み取り」を許すかどうかの業務判断が変わるため、そこを決めてから入れる。
 */
export async function callOcrFields(
  endpoint: string,
  apiKey: string,
  body: { image: string; imageType: "base64" | "url"; fields: unknown; prompt?: string },
  opts: { timeoutMs: number; maxRetry: number },
): Promise<OcrCallResult> {
  const started = Date.now();
  let attempts = 0;
  let lastError: OcrError | null = null;

  for (let i = 0; i <= opts.maxRetry; i++) {
    attempts++;
    try {
      const ok = await once(endpoint, apiKey, body, opts.timeoutMs);
      return { ok, ms: Date.now() - started, attempts };
    } catch (e) {
      if (!(e instanceof OcrError)) throw e;
      lastError = e;
      if (i >= opts.maxRetry || !isRetryable(e)) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastError ?? new OcrError("network", null, null, null, null, "OCR呼び出しに失敗しました");
}
