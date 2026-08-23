/**
 * Google 認証だけを切り離して確認するスクリプト。
 *
 * スプレッドシートを用意する前に、サービスアカウントJSONのパース・PEMの読み込み・
 * JWT署名・トークン交換がすべて通ることを確認できる。
 * ここが通れば、残る失敗要因は「シートの共有漏れ」と「タブ名の間違い」の2つに絞れる。
 *
 * Web Crypto API は Node にもあるので、Workers 用の実装をそのまま動かしている。
 * Google のトークンエンドポイントを1回叩くだけで、課金はない。
 *
 *   npm run probe:auth
 */
import { readFileSync } from "node:fs";
import { getGoogleAccessToken } from "../src/sheets/auth";

/** .dev.vars を dotenv 形式で読む（クォートで囲まれていれば剥がす） */
function readDevVar(name: string): string {
  for (const line of readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
    if (!line.startsWith(`${name}=`)) continue;
    let v = line.slice(name.length + 1).trim();
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
      v = v.slice(1, -1);
    }
    return v;
  }
  throw new Error(`${name} が .dev.vars にありません`);
}

const sa = readDevVar("GOOGLE_SERVICE_ACCOUNT_JSON");
const parsed = JSON.parse(sa) as { client_email?: string };
console.log("① サービスアカウントJSONのパース      OK");
console.log("   client_email:", parsed.client_email ?? "(無し)");
console.log("   → このアドレスにスプレッドシートを「編集者」で共有してください");

const token = await getGoogleAccessToken(sa);
console.log("② JWT署名とトークン交換              OK");
console.log(`   アクセストークン ${token.length} 文字を取得（値は表示しません）`);
console.log("");
console.log("ここまで通れば、残る失敗要因はシートの共有漏れとタブ名の間違いだけです。");
