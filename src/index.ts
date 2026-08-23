import { Hono } from "hono";
import { loadConfig, requireSecrets } from "./config";
import { FIELD_SPEC } from "./fields";
import { callOcrFields, OcrError } from "./ocr/client";
import { parseSlip } from "./ocr/extract";
import { buildOverlay } from "./overlay";
import { getGoogleAccessToken } from "./sheets/auth";
import { valuesAppend, valuesGet } from "./sheets/api";
import { REGISTER_HEADER, REVIEW_HEADER, toRegisterRows, toReviewRows } from "./sheets/rows";
import { toOrderLines, type OrderLine } from "./verify/match";
import { verify } from "./verify/index";
import type { Env, OcrSuccess, Slip, Verdict } from "./types";

const app = new Hono<{ Bindings: Env }>();

/** JST の ISO8601（Workers のタイムゾーンは UTC なのでオフセットを明示して作る） */
function nowJst(): string {
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return jst.toISOString().replace("Z", "+09:00");
}

interface SheetsWriteResult {
  register: { updatedRows: number };
  review: { updatedRows: number };
}

/**
 * 判定結果をスプレッドシートに書く。
 *
 * 書く順序は「要確認 → 登録」。
 * 登録が成功して要確認が落ちると「全部OKだった」と誤認させ、取りこぼしが無音になる。
 * 逆順なら失敗はエラーとして表面化し、再実行しても要確認が重複するだけで済む
 * （全行に run_id が入っているので run 単位で消せる）。
 */
async function writeSheets(
  env: Env,
  cfg: ReturnType<typeof loadConfig>,
  token: string,
  v: Verdict,
  slip: Slip,
): Promise<SheetsWriteResult> {
  const at = nowJst();
  const reviewRows = toReviewRows(v, slip, at);
  const registerRows = toRegisterRows(v, slip, at);

  const review = await valuesAppend(token, env.GOOGLE_SHEET_ID, cfg.reviewRange, reviewRows);
  const register = await valuesAppend(token, env.GOOGLE_SHEET_ID, cfg.registerRange, registerRows);

  return {
    review: { updatedRows: review.updatedRows },
    register: { updatedRows: register.updatedRows },
  };
}

function buildResponse(
  slip: Slip,
  v: Verdict,
  timings: { ocrMs: number | null; totalMs: number; attempts: number },
  sheets: SheetsWriteResult | null,
  mode: "ocr" | "replay",
) {
  // 確認画面の判定枠。検算に使ったのと同じ slip / v から組むので、枠と表の判定がずれない
  const overlay = buildOverlay(slip, v);
  const planned = { register: 0, review: 0, excluded: 0 };
  for (const r of overlay.rows) planned[r.disposition] += 1;
  return {
    runId: v.runId,
    mode,
    timings,
    slip: {
      vendor: slip.header.vendor,
      slip_no: slip.header.slip_no,
      order_no: slip.header.order_no,
      issue_date: slip.header.issue_date,
      issue_date_printed: slip.header.issue_date_printed,
      subtotal: slip.header.subtotal,
      tax: slip.header.tax,
      total: slip.header.total,
    },
    verdict: {
      slipState: v.slipState,
      arith: v.arith,
      rows: v.rows,
      slipIssues: v.slipIssues,
      health: v.health,
    },
    notes: slip.notes,
    sheets,
    // 行ごとの最終的な行き先の内訳。replay のときは「登録される予定」（書き込んでいない）
    planned,
    image: slip.image,
    overlay,
    // 応答を丸ごと返す（デバッグと、同一応答から枠と検算を描くため。
    // 同じ画像でも読み直すと値の表記と座標が動くので、別コールから取ると枠が本文とずれる）
    raw: slip.raw,
  };
}

/** 発注マスタを読む。OCRより前に呼ぶ（課金と27秒待ちの前に設定ミスを落とすため） */
async function loadOrders(
  env: Env,
  cfg: ReturnType<typeof loadConfig>,
  token: string,
): Promise<OrderLine[]> {
  const values = await valuesGet(token, env.GOOGLE_SHEET_ID, cfg.ordersRange);
  return toOrderLines(values);
}

app.get("/api/health", async (c) => {
  const cfg = loadConfig(c.env);
  const body: Record<string, unknown> = { ok: true };

  if (c.req.query("sheets") === "1") {
    // 認証とシートアクセスを段階に分けて報告する。
    // まとめて1つのエラーにすると「鍵が悪いのか、共有していないのか、タブ名が違うのか」が
    // 切り分けられず、セットアップで詰まる箇所になる。
    const steps: Record<string, unknown> = {};

    if (!c.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
      return c.json(
        { ok: false, sheets: { ok: false, step: "auth", error: "GOOGLE_SERVICE_ACCOUNT_JSON が設定されていません" } },
        500,
      );
    }

    let token: string;
    try {
      // ここが通れば、サービスアカウントJSONのパース・PEM読み込み・JWT署名・トークン交換の
      // 4つが全部正しい（.dev.vars のクォートの扱いも含めて確認できる）
      token = await getGoogleAccessToken(c.env.GOOGLE_SERVICE_ACCOUNT_JSON);
      steps.auth = "ok";
      steps.client_email = (JSON.parse(c.env.GOOGLE_SERVICE_ACCOUNT_JSON) as { client_email?: string })
        .client_email ?? null;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ ok: false, sheets: { ok: false, step: "auth", error: msg } }, 500);
    }

    if (!c.env.GOOGLE_SHEET_ID || c.env.GOOGLE_SHEET_ID.startsWith("REPLACE_WITH")) {
      // 認証は通っているので、その事実を返してから未設定を伝える
      return c.json({
        ok: false,
        sheets: {
          ok: false,
          step: "sheet_id",
          ...steps,
          error:
            "認証は通りました。あとはスプレッドシートを作成し、上の client_email に編集者権限で共有して、IDを .dev.vars の GOOGLE_SHEET_ID に入れてください",
        },
      });
    }

    try {
      // ヘッダ行を読むだけで、共有設定とタブ名の2点が同時に検証できる
      const headerRange = cfg.ordersRange.replace(/!A2:F$/, "!A1:F1");
      const header = await valuesGet(token, c.env.GOOGLE_SHEET_ID, headerRange);
      const orders = await loadOrders(c.env, cfg, token);
      body.sheets = { ok: true, ...steps, header: header[0] ?? [], orderLines: orders.length };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const hint = msg.includes("403")
        ? "（サービスアカウントにスプレッドシートを共有していない可能性があります）"
        : msg.includes("Unable to parse range") || msg.includes("400")
          ? "（タブ名が 発注データ / 登録 / 要確認 になっているか確認してください）"
          : msg.includes("404")
            ? "（GOOGLE_SHEET_ID が違う可能性があります）"
            : "";
      return c.json({ ok: false, sheets: { ok: false, step: "sheet_access", ...steps, error: msg + hint } }, 500);
    }
  }
  return c.json(body);
});

/**
 * 本番経路。画像を受け取って OCR → 検算 → 突合 → Sheets 登録。
 * ここが唯一の課金経路（1リクエスト = 1スキャン）。
 */
app.post("/api/ocr", async (c) => {
  const started = Date.now();
  const cfg = loadConfig(c.env);

  // リクエストの妥当性を先に見る。設定不備(500)より前に 400/413 を返すことで、
  // 「送った画像が大きすぎる」という原因が設定エラーに隠れないようにする
  let payload: { image?: string; imageType?: string };
  try {
    payload = await c.req.json();
  } catch {
    return c.json({ error: { kind: "bad_request", message: "JSONを解釈できませんでした" } }, 400);
  }
  const image = payload.image;
  if (!image) {
    return c.json({ error: { kind: "bad_request", message: "image がありません" } }, 400);
  }
  // base64 の長さから元バイト数を概算し、上限を超えていたら OCR を呼ぶ前に落とす。
  // ドキュメントの実際の上限は JSONボディ 28MB（base64 は約1.33倍なので元画像 約20MB 相当）。
  // なお 32MiB を超えるリクエストは API に届く前に Google Cloud 側で遮断され、
  // 応答が JSON ではなく HTML の 413 になる。ここで手前で落としておけばその経路には入らない。
  const approxBytes = Math.floor((image.length * 3) / 4);
  if (approxBytes > cfg.maxImageBytes) {
    return c.json(
      {
        error: {
          kind: "too_large",
          message: `画像が大きすぎます（約${Math.round(approxBytes / 1024)}KB / 上限${Math.round(cfg.maxImageBytes / 1024)}KB）。送信前に縮小してください`,
        },
      },
      413,
    );
  }

  const missing = requireSecrets(c.env, ["ocr", "sheets"]);
  if (missing) return c.json({ error: { kind: "config", message: missing } }, 500);

  const runId = crypto.randomUUID();

  try {
    // 先に Sheets 側を確かめる。タブ名の打ち間違いや共有漏れで後段が落ちるなら、
    // 1スキャンと27秒を払う前に落とすべき（追加コストは往復300ms程度）
    const token = await getGoogleAccessToken(c.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const orders = await loadOrders(c.env, cfg, token);

    const call = await callOcrFields(
      cfg.ocrEndpoint,
      c.env.SPACE_OCR_API_KEY,
      { image, imageType: "base64", fields: FIELD_SPEC },
      { timeoutMs: cfg.ocrTimeoutMs, maxRetry: cfg.ocrMaxRetry },
    );

    const slip = parseSlip(call.ok);
    const v = verify({ slip, orders, tolerance: cfg.toleranceYen, runId });
    const sheets = await writeSheets(c.env, cfg, token, v, slip);

    return c.json(
      buildResponse(slip, v, { ocrMs: call.ms, totalMs: Date.now() - started, attempts: call.attempts }, sheets, "ocr"),
    );
  } catch (e) {
    if (e instanceof OcrError) {
      console.error(
        `[ocr] run=${runId} kind=${e.kind} status=${e.status} code=${e.code} requestId=${e.requestId}`,
      );
      return c.json(
        {
          error: {
            kind: e.kind,
            status: e.status,
            code: e.code,
            requestId: e.requestId,
            message: e.userMessage(),
          },
        },
        502,
      );
    }
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[error] run=${runId} ${msg}`);
    return c.json({ error: { kind: "internal", message: msg } }, 500);
  }
});

/**
 * 保存済みの応答を投げ込んで検算 → 突合だけを走らせるドライラン。
 * OCR を呼ばないので課金ゼロ・待ち時間ゼロで後半の経路と確認画面を検証できる。
 * Sheets には書き込まない。「登録される予定の行」を planned / overlay.rows[].disposition で返す。
 */
app.post("/api/replay", async (c) => {
  const started = Date.now();
  const cfg = loadConfig(c.env);
  // 発注マスタの読み取りは行う。止めると突合の相手がいなくなり、全行が「発注データに無い商品コード」で
  // 不一致になって検算の検証にならない。読み取りは課金ゼロで無害。
  const missing = requireSecrets(c.env, ["sheets"]);
  if (missing) return c.json({ error: { kind: "config", message: missing } }, 500);

  let raw: OcrSuccess;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: { kind: "bad_request", message: "JSONを解釈できませんでした" } }, 400);
  }
  if (raw?.status !== "success" || !raw.data) {
    return c.json({ error: { kind: "bad_request", message: "応答が success ではありません" } }, 400);
  }
  // 確認画面の座標系は data.image が唯一の基準。無い応答は枠を描けないので先に弾く
  const img = raw.data.image;
  if (!img || typeof img.width !== "number" || typeof img.height !== "number") {
    return c.json({ error: { kind: "bad_request", message: "応答に data.image（読み取り寸法）がありません" } }, 400);
  }

  const runId = crypto.randomUUID();
  try {
    const token = await getGoogleAccessToken(c.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const orders: OrderLine[] = await loadOrders(c.env, cfg, token);
    const slip = parseSlip(raw);
    const v = verify({ slip, orders, tolerance: cfg.toleranceYen, runId });
    // Sheets には書き込まない。登録される予定の行は planned / overlay.rows[].disposition で返す
    return c.json(
      buildResponse(slip, v, { ocrMs: null, totalMs: Date.now() - started, attempts: 0 }, null, "replay"),
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[replay] run=${runId} ${msg}`);
    return c.json({ error: { kind: "internal", message: msg } }, 500);
  }
});

/** シートの見出し行をコピーしやすい形で返す（初期セットアップ用） */
app.get("/api/headers", (c) =>
  c.json({ register: REGISTER_HEADER, review: REVIEW_HEADER }),
);

export default app;
