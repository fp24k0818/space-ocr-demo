// Google Sheets API v4 の薄いクライアント。
// Cloudflare Workers ランタイム専用(nodejs_compat 無効)。Web標準の fetch のみで完結させる。
// 認証済みアクセストークンは呼び出し側(auth.ts の getGoogleAccessToken など)から受け取る。

const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";

/** spreadsheets.values.get の応答本文(必要な項目のみ)。 */
interface ValuesGetResponse {
  range?: string;
  majorDimension?: string;
  values?: string[][];
}

/** spreadsheets.values.append の応答本文(必要な項目のみ)。 */
interface ValuesAppendResponse {
  updates?: {
    updatedRange?: string;
    updatedRows?: number;
  };
}

/**
 * 応答が失敗(res.ok === false)だった場合に、日本語のエラーメッセージを組み立てる。
 * トークンなどの機密値は引数に取らないため、メッセージに混ざる心配は無い。
 * 本文は先頭500文字までに切り詰める。
 */
async function buildErrorMessage(label: string, res: Response): Promise<string> {
  const text = await res.text();
  return `Sheets API ${label} エラー (${res.status}): ${text.slice(0, 500)}`;
}

/**
 * spreadsheets.values.get。range は A1記法(例: "'発注データ'!A2:F")。
 * 値が入っていないセルは "" で埋めず、行ごとの長さが不揃いなまま返す
 * (Sheets API 自体がそう返してくるため、加工せずそのまま渡す)。
 * シートが空で values が応答に含まれない場合は空配列を返す。
 */
export async function valuesGet(
  token: string,
  sheetId: string,
  range: string,
): Promise<string[][]> {
  const url = `${SHEETS_BASE}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(await buildErrorMessage("values.get", res));
  }
  const json = (await res.json()) as ValuesGetResponse;
  return json.values ?? [];
}

/**
 * spreadsheets.values.append。表の末尾に行を追加する。
 *
 * - rows が空配列のときは HTTPリクエストを送らず、即座に updatedRows: 0 を返す
 *   (空の values で append すると 400 になるため、無駄なリクエストを避ける)。
 * - valueInputOption=RAW を必ず使う。理由:
 *     ① "2026-08-17" のような文字列が日付シリアル値に自動変換されるのを防ぐ
 *     ② "ITM-101" のような文字列がスプレッドシート側の書式推測で勝手に解釈されるのを防ぐ
 *     ③ "=" で始まる文字列が数式として評価されるのを防ぐ(数式インジェクション対策)
 *   USER_ENTERED を使うとこれらが起きうるため、常に RAW で送る。
 */
export async function valuesAppend(
  token: string,
  sheetId: string,
  range: string,
  rows: (string | number)[][],
): Promise<{ updatedRows: number; updatedRange: string }> {
  if (rows.length === 0) {
    return { updatedRows: 0, updatedRange: "" };
  }

  // ":append" はエンコードしない。range 部分だけを encodeURIComponent し、
  // その後ろに ":append" をそのまま連結する(":" までエンコードすると
  // Sheets API 側がエンドポイントを解釈できなくなるため)。
  const url =
    `${SHEETS_BASE}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}:append` +
    `?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values: rows }),
  });
  if (!res.ok) {
    throw new Error(await buildErrorMessage("values.append", res));
  }
  const json = (await res.json()) as ValuesAppendResponse;
  return {
    updatedRows: json.updates?.updatedRows ?? 0,
    updatedRange: json.updates?.updatedRange ?? "",
  };
}
