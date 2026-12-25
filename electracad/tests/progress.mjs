/* 設計進捗レポートと Claude Duet 連携。

   ・report  : 図面から 7 ステップの残件を自動で数える (回路図=検図エラー / I/O 未記入 /
              型式なし / 端子の未紐づけ / 検図の警告 / 署名 / 出図)。手で付ける ✓ は無い。
              図面を直すと残件が減り、完了率が上がる
   ・md      : Markdown に案件名・完了率・各ステップ・次にやること・検図エラーが入る
   ・dialog  : プロジェクト › 設計進捗… で 7 行の表が出る。file:// では Slack/Webhook の欄は無く、
              「レポートをコピー」と「Duet の指示文をコピー」だけ (クラウドの欄は https のときだけ)
   ・duet    : 指示文に 7 ステップ・ブリーフィング・催促・設計完了後のタスク起こしが書いてあり、
              閲覧専用リンクを毎朝 ?format=md で読む指示になる (未発行なら差し込み欄)。Slack は出てこない */
import { chromium } from "playwright-core";
const b = await chromium.launch({
  executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1194/chrome-linux/chrome",
  args: ["--no-sandbox"],
});
const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
const errs = []; p.on("pageerror", e => errs.push(String(e)));
await p.goto(`file://${new URL("../index.html", import.meta.url).pathname}`);
await p.waitForTimeout(900);

const R = await p.evaluate(async () => {
  const out = {};
  App.project = newProject("進捗テスト"); UI.renumberPages();
  const pg = App.project.pages.find(isDrawingPage); App.pageIdx = App.project.pages.indexOf(pg); applySheet(pg);
  pg.devices.length = 0; pg.wires.length = 0;
  const meta = projectMeta(); meta.designer = ""; meta.checker = "";
  // 型式なしのコイル (記号の既定の型式も無い状態にする)、紐づけ無しの端子、タグ重複 (検図エラー)
  const typ0 = symOf("coil").typ; symOf("coil").typ = "";
  const k = addDevice(pg, "coil", 100, 100, { tag: "-K1" }); k.typeRef = "";
  const k2 = addDevice(pg, "coil", 180, 100, { tag: "-K1" }); k2.typeRef = "X";
  const t = addDevice(pg, "terminal", 140, 100, {});
  App.labelRev++;
  const r0 = buildProgressReport();
  const st = key => r0.steps.find(s => s.key === key);
  out.report = { total: r0.total, parts: st("parts").left, terms: st("terminals").left, sign: st("sign").left, release: st("release").ok,
    circuitOk: st("circuit").ok, hasErr: r0.drcErrors.length > 0, noUndef: r0.drcErrors.every(t => !/undefined/.test(t)), percent: r0.percent, tasks: r0.myTasks.join("|") };
  // 直すと進む: 型式を入れる・端子台へ紐づける・署名・タグ重複を直す
  k.typeRef = "MY-2N"; k2.tag = "-K2"; const x1 = stripAdd({}); termLink(t, x1.id, "1", 1); meta.designer = "設計"; meta.checker = "検図"; App.labelRev++;
  const r1 = buildProgressReport();
  out.report.after = { parts: r1.steps.find(s => s.key === "parts").left, terms: r1.steps.find(s => s.key === "terminals").left,
    sign: r1.steps.find(s => s.key === "sign").ok, circuitOk: r1.steps.find(s => s.key === "circuit").ok, more: r1.done > r0.done };
  symOf("coil").typ = typ0;
  // 記号に既定の型式 (coil の typ) があれば、型式欄が空でも「型式なし」には数えない
  const k3 = addDevice(pg, "coil", 220, 100, { tag: "-K3" }); k3.typeRef = ""; App.labelRev++;
  out.report.defaultTyp = { typ: !!typ0, parts: buildProgressReport().steps.find(s2 => s2.key === "parts").left };
  pg.devices.splice(pg.devices.indexOf(k3), 1); App.labelRev++;
  // ── md ──
  const md = progressMarkdown(r1);
  out.md = { title: md.includes("*電気設計 進捗* — 進捗テスト"), pct: new RegExp(`${r1.done}/${r1.total} ステップ完了 \\(${r1.percent}%\\)`).test(md),
    steps: ["回路図", "I/O 割付", "部品選定 (型式)", "端子台", "検図 (DRC)", "署名 (設計・検図)", "設計完了 (出図)"].every(n => md.includes(n)),
    next: md.includes("*次にやること*"), ver: md.includes(`ElectraCAD V${APP_VERSION}`) };
  // ── dialog ──
  let clip = ""; navigator.clipboard.writeText = async t => { clip = t; };
  UI.openProgress();
  const rows = document.querySelectorAll("#pgSteps tr").length;
  const noSlack = !document.querySelector("#pgHook") && !document.querySelector("#pgPost") && !document.querySelector("#pgChan") && !document.querySelector("#pgJson");
  const noCloudUi = !document.querySelector("#pgShare") && !document.querySelector("#pgJob");   // file:// なのでクラウドの欄は無い
  document.querySelector("#pgCopyMd").click(); await new Promise(r => setTimeout(r, 50));
  const copiedMd = clip.includes("*電気設計 進捗* — 進捗テスト");
  document.querySelector("#pgDuet").click(); await new Promise(r => setTimeout(r, 50));
  const copiedDuet = clip.includes("毎朝 8:30") && clip.includes("<設計進捗ダイアログで発行した閲覧専用リンク>?format=md");
  document.querySelector("#pgClose").click();
  out.dialog = { rows, noSlack, noCloudUi, copiedMd, copiedDuet, closed: !document.querySelector("#pgSteps") };
  // ── duet ──
  const dp = progressDuetPrompt("");
  out.duet = ["回路図", "I/O 割付", "部品選定", "端子台", "検図", "署名", "設計完了", "ブリーフィング", "催促", "購買へ部品表", "製作", "客先へ図面を提出"].every(w => dp.includes(w)) && !/Slack|webhook/i.test(dp);
  // 閲覧専用リンクを渡すと、そのリンクを毎朝読む指示になる
  const dl = progressDuetPrompt("https://x.example/share/abc");
  out.duetLink = dl.includes("https://x.example/share/abc?format=md") && dl.includes("毎朝") && !dl.includes("<設計進捗") && dl.includes("購買へ部品表");
  out.menu = Object.values(MENUS).flat().filter(i => i.label === "設計進捗 (Claude Duet 連携)…").length === 2;
  return out;
});
const checks = {
  noPageErrors: errs.length === 0,
  report: R.report.total === 7 && R.report.parts === 1 && R.report.terms === 1 && R.report.sign === 2 && R.report.release === false && !R.report.circuitOk && R.report.hasErr && R.report.noUndef &&
    /型式なし/.test(R.report.tasks) && /端子 1 点/.test(R.report.tasks) && /検図エラー/.test(R.report.tasks) && /検図者を決めて/.test(R.report.tasks) &&
    R.report.defaultTyp.typ && R.report.defaultTyp.parts === 0 &&
    R.report.after.parts === 0 && R.report.after.terms === 0 && R.report.after.sign && R.report.after.circuitOk && R.report.after.more,
  md: R.md.title && R.md.pct && R.md.steps && R.md.next && R.md.ver,
  dialog: R.dialog.rows === 7 && R.dialog.noSlack && R.dialog.noCloudUi && R.dialog.copiedMd && R.dialog.copiedDuet && R.dialog.closed,
  duet: R.duet === true,
  duetLink: R.duetLink === true,
  menu: R.menu === true,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R, errs: errs.slice(0, 3) }, null, 1));
await b.close();
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); process.exit(1); }
console.log("progress OK");
