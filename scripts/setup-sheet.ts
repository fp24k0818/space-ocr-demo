/**
 * 既存の空スプレッドシートを、このデモ用に整える。
 *
 *   npm run setup:sheet -- <スプレッドシートのURL または ID>
 *
 * やること:
 *   1. 「発注データ」「登録」「要確認」のうち存在しないタブを作る
 *   2. 見出し行と発注マスタ（fixtures/orders-master.tsv）を投入する
 *   3. 既定の「シート1」が空なら削除する
 *   4. .dev.vars の GOOGLE_SHEET_ID を設定する
 *
 * なぜ「既存のシート」を受け取る形なのか:
 * サービスアカウントは Drive のストレージ容量が 0 バイトで（storageQuota.limit = "0"）、
 * 新規ファイルを作成できない（403 PERMISSION_DENIED）。Google の仕様。
 * 一方、人が作ったファイルに共有してもらえば、その中身の編集は問題なく行える。
 * だから「作る」は人がやり、「整える」はこちらでやる分担にしている。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { getGoogleAccessToken } from "../src/sheets/auth";
import { REGISTER_HEADER, REVIEW_HEADER } from "../src/sheets/rows";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const TABS = ["発注データ", "登録", "要確認"] as const;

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

async function api(url: string, token: string, method: string, body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    const hint =
      res.status === 403
        ? "\n   → サービスアカウントに編集者権限で共有されているか確認してください"
        : res.status === 404
          ? "\n   → スプレッドシートIDが違う可能性があります"
          : "";
    throw new Error(`${method} ${res.status}: ${text.slice(0, 400)}${hint}`);
  }
  return text ? JSON.parse(text) : {};
}

/** URL でも ID でも受け取れるようにする */
function toSheetId(arg: string): string {
  const m = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(arg);
  return m?.[1] ?? arg.trim();
}

const arg = process.argv[2];
if (!arg) {
  console.error("使い方: npm run setup:sheet -- <スプレッドシートのURL または ID>");
  process.exit(2);
}
const sheetId = toSheetId(arg);

const token = await getGoogleAccessToken(readDevVar("GOOGLE_SERVICE_ACCOUNT_JSON"));
console.log("① 認証                   OK");

// --- 既存のタブを見る ---
const meta = await api(`${SHEETS}/${sheetId}?fields=properties.title,sheets.properties`, token, "GET");
const existing: { title: string; sheetId: number; index: number }[] = (meta.sheets ?? []).map(
  (s: any) => ({ title: s.properties.title, sheetId: s.properties.sheetId, index: s.properties.index }),
);
console.log(`② スプレッドシートに接続  OK  「${meta.properties?.title ?? "(無題)"}」`);
console.log(`   既存タブ: ${existing.map((s) => s.title).join(" / ") || "(なし)"}`);

// --- 足りないタブを作る ---
const missing = TABS.filter((t) => !existing.some((s) => s.title === t));
if (missing.length > 0) {
  await api(`${SHEETS}/${sheetId}:batchUpdate`, token, "POST", {
    requests: missing.map((title) => ({ addSheet: { properties: { title } } })),
  });
  console.log(`③ タブ作成               OK  ${missing.join(" / ")}`);
} else {
  console.log("③ タブ作成               不要（3タブすべて存在）");
}

// --- 見出しと発注データを投入 ---
const ordersRows = readFileSync("fixtures/orders-master.tsv", "utf8")
  .trimEnd()
  .split("\n")
  .map((l) => l.split("\t"));
await api(`${SHEETS}/${sheetId}/values:batchUpdate`, token, "POST", {
  // RAW にすることで 2026-08-17 が日付シリアルに化けず、ITM-101 も勝手に解釈されない。
  // = で始まる文字列が数式として評価されるのも防げる。
  valueInputOption: "RAW",
  data: [
    { range: "'発注データ'!A1", values: ordersRows },
    { range: "'登録'!A1", values: [REGISTER_HEADER] },
    { range: "'要確認'!A1", values: [REVIEW_HEADER] },
  ],
});
console.log("④ 見出しと発注データ投入  OK");
console.log(
  `   発注データ ${ordersRows.length - 1}行 / 登録 ${REGISTER_HEADER.length}列 / 要確認 ${REVIEW_HEADER.length}列`,
);

// --- 既定の「シート1」が空なら消す（デモの見た目を整えるだけ。中身があれば触らない） ---
const defaultTab = existing.find((s) => s.title === "シート1" || s.title === "Sheet1");
if (defaultTab) {
  const check = await api(
    `${SHEETS}/${sheetId}/values/${encodeURIComponent(`'${defaultTab.title}'!A1:Z10`)}`,
    token,
    "GET",
  );
  if (!check.values || check.values.length === 0) {
    await api(`${SHEETS}/${sheetId}:batchUpdate`, token, "POST", {
      requests: [{ deleteSheet: { sheetId: defaultTab.sheetId } }],
    });
    console.log(`⑤ 既定タブ「${defaultTab.title}」  空だったので削除`);
  } else {
    console.log(`⑤ 既定タブ「${defaultTab.title}」  中身があるので残しました`);
  }
} else {
  console.log("⑤ 既定タブ               なし");
}

// --- .dev.vars に ID を設定 ---
// スプレッドシートIDは推測不能な識別子なので secret として扱っている（wrangler.jsonc の vars には置かない）。
// そのため、この分岐のどの経路でも ID の全文を標準出力に出さない。
// 「置換結果が元と同じ」は失敗ではなく、既に同じIDが入っていた＝設定済みという意味。
// 本当に手当てが要るのは GOOGLE_SHEET_ID の行が存在しないときだけ。
const devVars = readFileSync(".dev.vars", "utf8");
const hasKeyLine = /^GOOGLE_SHEET_ID=.*$/m.test(devVars);
if (!hasKeyLine) {
  console.log("⑥ .dev.vars              GOOGLE_SHEET_ID の行がありません。次の行を追加してください:");
  console.log("     GOOGLE_SHEET_ID=<このスクリプトに渡したシートのID>");
} else {
  const replaced = devVars.replace(/^GOOGLE_SHEET_ID=.*$/m, `GOOGLE_SHEET_ID=${sheetId}`);
  if (replaced === devVars) {
    console.log("⑥ .dev.vars              GOOGLE_SHEET_ID は既に同じIDが入っています（変更なし）");
  } else {
    writeFileSync(".dev.vars", replaced);
    console.log("⑥ .dev.vars              GOOGLE_SHEET_ID を設定しました");
  }
}

console.log("");
// ここでも ID の全文は出さない（同じ理由）。URL が要るならブラウザの履歴か .dev.vars を見れば足りる。
console.log(`対象シート: ${sheetId.slice(0, 6)}…（ID は表示しません）`);
console.log("次: wrangler dev を再起動して  curl -s 'http://localhost:8787/api/health?sheets=1'");
