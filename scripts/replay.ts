/**
 * 保存済みの応答で検算・突合だけを回す検証スクリプト。
 *
 * space ocr は 1コール = 1スキャンの課金があり、実測で32項目27秒かかる。
 * 判定ロジックの検証でそれを毎回払うのは無駄なので、
 * 素振りで保存した本物の応答（fixtures/*.json）を入力にして検算層だけを動かす。
 * verify 配下が fetch も env も触らない純関数になっているのはこのため。
 *
 *   npm run replay -- fixtures/resp-p1-digital.json --orders fixtures/orders-master.tsv
 *
 * 終了コード: 0 = 登録可 / 1 = 要確認あり（NG経路の検証で使う）
 */
import { readFileSync } from "node:fs";
import { parseSlip } from "../src/ocr/extract";
import { parseOrdersTsv } from "../src/verify/match";
import { verify } from "../src/verify/index";
import { flattenLines, yen } from "../src/util/text";
import type { OcrSuccess } from "../src/types";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const respPath = process.argv[2];
if (!respPath) {
  console.error("使い方: npm run replay -- <応答JSON> [--orders <TSV>] [--tolerance 1]");
  process.exit(2);
}
const ordersPath = arg("orders");
const tolerance = Number(arg("tolerance", "1"));

const raw = JSON.parse(readFileSync(respPath, "utf8")) as OcrSuccess;
if (raw.status !== "success" || !raw.data) {
  console.error(`応答が success ではありません: ${respPath}`);
  process.exit(2);
}

const orders = ordersPath ? parseOrdersTsv(readFileSync(ordersPath, "utf8")) : [];
const slip = parseSlip(raw);
const v = verify({ slip, orders, tolerance, runId: "replay" });

const h = slip.header;
console.log(`入力       ${respPath}`);
console.log(
  `伝票       ${h.slip_no ?? "—"} / ${h.order_no ?? "—"} / ${h.issue_date ?? "—"}（印字: ${h.issue_date_printed ?? "—"}）`,
);
console.log(`納品元     ${flattenLines(h.vendor) || "—"}`);
console.log(
  `API健全性  declared ${v.health.declared} / returned ${v.health.returned} / boxed ${v.health.boxed} / verified ${v.health.verified} / flagged ${v.health.flaggedCount}件 / notes ${v.health.notesCount}件`,
);
console.log(
  `検算       明細合計 ${yen(v.arith.rowSum)} / 印字小計 ${yen(v.arith.printedSubtotal)} / 差 ${v.arith.diff ?? "—"}（許容±${v.arith.tolerance}） → ${v.arith.diff == null ? "判定不能" : Math.abs(v.arith.diff) <= v.arith.tolerance ? "OK" : "NG"}`,
);
console.log(
  `参考       消費税 印字 ${yen(v.arith.taxPrinted)} / 切り捨て試算 ${yen(v.arith.taxExpected)} / 合計 ${yen(h.total)}  ※税は検算対象外`,
);
console.log("");
console.log("#  code     品名                                数量   単価    金額     検算     突合            判定");
for (const r of v.rows) {
  const label = r.state === "ok" ? "OK" : r.state === "ng" ? "要確認" : "対象外";
  console.log(
    [
      String(r.index + 1).padEnd(2),
      (r.code ?? "—").padEnd(8),
      (r.name ?? "—").padEnd(34),
      String(r.qty ?? "—").padStart(4),
      String(r.unit_price ?? "—").padStart(6),
      String(r.amount ?? "—").padStart(8),
      String(r.expectedAmount ?? "—").padStart(8),
      (r.matchLabel ?? "—").padEnd(14),
      label,
    ].join(" "),
  );
  for (const i of r.issues) {
    console.log(`   └ [${i.severity}] ${i.message}`);
  }
}
if (v.slipIssues.length > 0) {
  console.log("");
  console.log("伝票・宣言レベル:");
  for (const i of v.slipIssues) console.log(`  [${i.severity}] (${i.code}) ${i.message}`);
}
if (slip.notes.length > 0) {
  console.log("");
  console.log("review.notes:");
  for (const n of slip.notes) console.log(`  ${n.path} / ${n.issue}`);
}
const warnCount = v.rows.reduce((a, r) => a + r.issues.filter((i) => i.severity === "warn").length, 0);
console.log("");
console.log(
  `結果       伝票 ${v.slipState === "ok" ? "登録可" : "要確認"} / 登録 ${v.register.length}行 / 要確認 ${v.review.length}行 / 対象外 ${v.rows.filter((r) => r.state === "excluded").length}行 / 警告 ${warnCount}件`,
);

process.exit(v.slipState === "ok" && v.review.length === 0 ? 0 : 1);
