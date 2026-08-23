// Google サービスアカウントによる JWT Bearer 認証で、Sheets API 用アクセストークンを取得する。
// Cloudflare Workers ランタイム専用の実装(nodejs_compat 無効)。
// Node の Buffer / node:crypto は使わず、Web標準の crypto.subtle / TextEncoder / btoa / atob のみで完結させる。

/** サービスアカウントの秘密鍵JSON(GCPからダウンロードするJSONファイル)の必要項目 */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";

// このクライアントで要求するスコープ。Sheets の読み書きのみに絞る(Drive 等の
// 余分な権限は要求しない = 最小権限の原則)。
/**
 * 既定のスコープ。Workers 側の実行時に必要なのはスプレッドシートの読み書きだけなので、
 * これ1本に絞ってある（流用元は Drive も含んでいたが不要）。
 *
 * 初回セットアップでスプレッドシートを作って共有するときだけ、
 * 呼び出し側が SCOPE_SETUP を明示的に渡す。実行時の経路では使わない。
 */
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

/**
 * セットアップ専用のスコープ。drive.file は「このサービスアカウントが作成したファイル」
 * にしか触れないので、フルの drive スコープより権限が狭い。
 * 共有設定（Drive API の permissions.create）を行うために必要。
 */
export const SCOPE_SETUP =
  "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file";

/** バイト列を JWT で使う base64url 文字列に変換する(パディングの '=' は除去)。 */
function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** PEM形式(-----BEGIN ... KEY-----)の秘密鍵から、DER形式のバイト列を取り出す。 */
function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** PEM秘密鍵を、署名に使える CryptoKey(RS256用)としてインポートする。 */
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const der = pemToDer(pem);
  return await crypto.subtle.importKey(
    "pkcs8",
    der.buffer as ArrayBuffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** サービスアカウントの認証情報から、Google OAuth2 用の署名済みJWT(RS256)を組み立てる。 */
async function signJwt(sa: ServiceAccountKey, scope: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: sa.client_email,
    scope,
    aud: sa.token_uri || GOOGLE_TOKEN_URI,
    iat: now,
    exp: now + 3600,
  };
  const enc = new TextEncoder();
  const headerB64 = base64url(enc.encode(JSON.stringify(header)));
  const claimsB64 = base64url(enc.encode(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${claimsB64}`;

  const key = await importPrivateKey(sa.private_key);
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    enc.encode(signingInput),
  );
  return `${signingInput}.${base64url(sig)}`;
}

/**
 * サービスアカウントJSON(1行の文字列。環境変数 = Cloudflare Secrets 経由で渡す想定)から、
 * Google Sheets API 用のアクセストークンを取得する。
 *
 * トークンのキャッシュは行わない。呼び出しのたびに新しくJWTを署名し、Googleのトークン
 * エンドポイントと交換する(Cloudflare Workers はリクエストごとに実行環境が分かれるため、
 * メモリ上のキャッシュは効果が薄く、あえて持たない)。
 */
export async function getGoogleAccessToken(
  serviceAccountJson: string,
  scope: string = SCOPE,
): Promise<string> {
  let sa: ServiceAccountKey;
  try {
    sa = JSON.parse(serviceAccountJson);
  } catch {
    // JSON.parse の例外オブジェクトそのものはメッセージに含めない(秘密鍵の断片が
    // エラー文言に紛れ込むのを避けるため)。
    throw new Error(
      "GOOGLE_SERVICE_ACCOUNT_JSON のパースに失敗。JSON 全文を1行に正しく入れてください",
    );
  }
  if (!sa.client_email || !sa.private_key) {
    throw new Error(
      "GOOGLE_SERVICE_ACCOUNT_JSON に client_email / private_key がありません",
    );
  }

  const jwt = await signJwt(sa, scope);
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: jwt,
  });

  const res = await fetch(sa.token_uri || GOOGLE_TOKEN_URI, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    // 応答本文にはトークンや秘密鍵は含まれないが、念のため先頭500文字に切り詰める。
    const text = await res.text();
    throw new Error(
      `Google token endpoint エラー (${res.status}): ${text.slice(0, 500)}`,
    );
  }
  const json = (await res.json()) as { access_token?: string; error?: string };
  if (!json.access_token) {
    // access_token 自体が無いので、json をそのまま出してもトークンは漏れない。
    throw new Error(`Google access_token が取得できません: ${JSON.stringify(json)}`);
  }
  return json.access_token;
}
