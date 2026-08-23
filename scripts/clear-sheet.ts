/**
 * 「登録」「要確認」タブのデータ行を消す（見出し行は残す）。
 *
 *   npm run clear
 *
 * 検証で同じ伝票を何度も流すと行が積み上がるため、デモや共有用のスクショを撮る前に使う。
 * 「発注データ」タブは触らない（マスタなので消してはいけない）。
 *
 * 注意: 同一伝票の二重登録防止はまだ実装していない。
 * 実装するなら「登録」タブの納品書番号（C列）を values.get で読んで、
 * 既に同じ slip_no があれば書き込まない、という形になる。
 */
import { readFileSync } from "node:fs";
import { getGoogleAccessToken } from "../src/sheets/auth";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const TARGETS = ["登録", "要確認"] as const;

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

const token = await getGoogleAccessToken(readDevVar("GOOGLE_SERVICE_ACCOUNT_JSON"));
const sheetId = readDevVar("GOOGLE_SHEET_ID");

for (const tab of TARGETS) {
  // A2 から下を消す。見出し行(A1)は残す
  const range = encodeURIComponent(`'${tab}'!A2:Z10000`);
  const res = await fetch(`${SHEETS}/${sheetId}/values/${range}:clear`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${tab} のクリアに失敗 ${res.status}: ${text.slice(0, 300)}`);
  console.log(`「${tab}」タブ  データ行をクリアしました（見出しは残しています）`);
}
console.log("「発注データ」タブは触っていません");
