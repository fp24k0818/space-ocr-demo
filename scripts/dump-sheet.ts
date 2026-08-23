/**
 * スプレッドシートの内容を端末に出す確認用スクリプト。
 *
 *   npm run dump -- 登録
 *   npm run dump -- 要確認
 *   npm run dump -- 発注データ
 *
 * ブラウザを開かずに「本当に行が入ったか」を確かめるために使う。
 */
import { readFileSync } from "node:fs";
import { getGoogleAccessToken } from "../src/sheets/auth";
import { valuesGet } from "../src/sheets/api";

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

const tab = process.argv[2] ?? "登録";
const token = await getGoogleAccessToken(readDevVar("GOOGLE_SERVICE_ACCOUNT_JSON"));
const rows = await valuesGet(token, readDevVar("GOOGLE_SHEET_ID"), `'${tab}'!A1:Z100`);

if (rows.length === 0) {
  console.log(`「${tab}」タブは空です`);
} else {
  console.log(`「${tab}」タブ: ${rows.length} 行（見出し込み）`);
  const header = rows[0] ?? [];
  for (const [i, row] of rows.entries()) {
    if (i === 0) continue;
    console.log(`\n--- ${i} 行目 ---`);
    for (const [j, cell] of row.entries()) {
      if (cell === "" || cell === undefined) continue;
      console.log(`  ${(header[j] ?? `col${j}`).padEnd(14)} ${cell}`);
    }
  }
}
