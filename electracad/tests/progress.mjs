/* 設計進捗レポートと Claude Duet 連携。

   ・report  : 図面から 7 ステップの残件を自動で数える (回路図=検図エラー / I/O 未記入 /
              型式なし / 端子の未紐づけ / 検図の警告 / 署名 / 出図)。手で付ける ✓ は無い。
              図面を直すと残件が減り、完了率が上がる
   ・md      : Markdown に案件名・完了率・各ステップ・次にやること・検図エラーが入る
   ・slack   : Slack Incoming Webhook へ no-cors の POST で {text} を送る。hooks.slack.com 以外は拒否
   ・release : 設計完了のあと (progressOnRelease) は設定 ON なら投稿、OFF なら送らない
   ・save    : 「上書き保存のたびに投稿」ON のとき保存で投稿する
   ・dialog  : プロジェクト › 設計進捗… で 7 行の表と Webhook 設定が出て、設定は localStorage に残る。
              Duet の指示文は Slack チャンネル名を含む
   ・duet    : 指示文に 7 ステップ・ブリーフィング・催促・設計完了後のタスク起こしが書いてある */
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
  // fetch を差し替えて Slack への送信を捕まえる
  const sent = []; window.fetch = async (url, opt) => { sent.push({ url, mode: opt && opt.mode, body: opt && opt.body }); return { ok: true }; };
  window.__sent = sent;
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
  // ── slack ──
  let bad = null;
  try { await progressPostSlack("x", "https://example.com/hook"); } catch (e) { bad = e.message; }
  await progressPostSlack("hello 進捗", "https://hooks.slack.com/services/T/B/x");
  out.slack = { rejected: /hooks\.slack\.com/.test(bad || ""), n: sent.length, url: sent[0] && sent[0].url, mode: sent[0] && sent[0].mode,
    body: sent[0] && JSON.parse(sent[0].body).text };
  // ── release ──
  progressSaveSettings({ webhook: "https://hooks.slack.com/services/T/B/y", onRelease: false, onSave: false, channel: "#電気設計-進捗" });
  const n0 = sent.length;
  out.release = { off: await progressOnRelease({ stamp: "2026-01-01 09:00", rev: "1", seq: 1, pages: 5, files: ["a.pdf"] }), offSent: sent.length - n0 };
  progressSaveSettings({ webhook: "https://hooks.slack.com/services/T/B/y", onRelease: true, onSave: false, channel: "#電気設計-進捗" });
  out.release.on = await progressOnRelease({ stamp: "2026-01-01 09:00", rev: "1", seq: 1, pages: 5, files: ["a.pdf"] });
  out.release.onSent = sent.length - n0;
  out.release.text = /設計完了 \(出図\) しました/.test(JSON.parse(sent[sent.length - 1].body).text) && /Rev 1 第 1 版/.test(JSON.parse(sent[sent.length - 1].body).text);
  // ── dialog ──
  UI.openProgress();
  const rows = document.querySelectorAll("#pgSteps tr").length;
  document.querySelector("#pgHook").value = "https://hooks.slack.com/services/T/B/z"; document.querySelector("#pgHook").dispatchEvent(new Event("change"));
  document.querySelector("#pgChan").value = "#denki"; document.querySelector("#pgChan").dispatchEvent(new Event("change"));
  document.querySelector("#pgOnSave").checked = true; document.querySelector("#pgOnSave").dispatchEvent(new Event("change"));
  const saved = progressSettings();
  const n1 = sent.length;
  document.querySelector("#pgPost").click(); await new Promise(r => setTimeout(r, 100));
  out.dialog = { rows, hook: saved.webhook, chan: saved.channel, onSave: saved.onSave, posted: sent.length - n1 === 1 && sent[sent.length - 1].url === "https://hooks.slack.com/services/T/B/z",
    prompt: progressDuetPrompt(saved.channel).includes("#denki") };
  document.querySelector("#pgClose").click();
  // ── duet ──
  const dp = progressDuetPrompt("");
  out.duet = ["回路図", "I/O 割付", "部品選定", "端子台", "検図", "署名", "設計完了", "ブリーフィング", "催促", "購買へ部品表", "製作", "客先へ図面を提出", "#電気設計-進捗"].every(w => dp.includes(w)) && dp.includes("Slack の");
  // 閲覧専用リンクがあるときは、Slack ではなくそのリンクを毎朝読む指示になる
  const dl = progressDuetPrompt("#denki", "https://x.example/share/abc");
  out.duetLink = dl.includes("https://x.example/share/abc?format=md") && dl.includes("毎朝") && !dl.includes("Slack の") && !dl.includes("#denki") && dl.includes("購買へ部品表");
  out.menu = JSON.stringify(Object.values(UI.menus || {})).includes("設計進捗") || !!document.querySelector("#menubar");
  return out;
});
// ── save: 上書き保存で投稿 (設定 ON) ──
const S = await p.evaluate(async () => {
  const n = window.__sent.length;
  progressSaveSettings({ webhook: "https://hooks.slack.com/services/T/B/z", onRelease: true, onSave: true, channel: "#denki" });
  App.fileHandle = null; App.pendingHandle = null;
  // showSaveFilePicker を潰して、ファイル保存は失敗しても投稿は走るか/走らないかを見る
  window.showSaveFilePicker = async () => { throw new DOMException("x", "AbortError"); };
  try { await UI.saveOver(); } catch (e) { /* 保存先なし */ }
  const onSent = window.__sent.length - n;
  progressSaveSettings({ webhook: "https://hooks.slack.com/services/T/B/z", onRelease: true, onSave: false, channel: "#denki" });
  try { await UI.saveOver(); } catch (e) { /* 保存先なし */ }
  return { onSent, offSent: window.__sent.length - n - onSent };
});

const checks = {
  noPageErrors: errs.length === 0,
  report: R.report.total === 7 && R.report.parts === 1 && R.report.terms === 1 && R.report.sign === 2 && R.report.release === false && !R.report.circuitOk && R.report.hasErr && R.report.noUndef &&
    /型式なし/.test(R.report.tasks) && /端子 1 点/.test(R.report.tasks) && /検図エラー/.test(R.report.tasks) && /検図者を決めて/.test(R.report.tasks) &&
    R.report.defaultTyp.typ && R.report.defaultTyp.parts === 0 &&
    R.report.after.parts === 0 && R.report.after.terms === 0 && R.report.after.sign && R.report.after.circuitOk && R.report.after.more,
  md: R.md.title && R.md.pct && R.md.steps && R.md.next && R.md.ver,
  slack: R.slack.rejected && R.slack.n === 1 && R.slack.url === "https://hooks.slack.com/services/T/B/x" && R.slack.mode === "no-cors" && R.slack.body === "hello 進捗",
  release: R.release.off === false && R.release.offSent === 0 && R.release.on === true && R.release.onSent === 1 && R.release.text,
  dialog: R.dialog.rows === 7 && R.dialog.hook === "https://hooks.slack.com/services/T/B/z" && R.dialog.chan === "#denki" && R.dialog.onSave && R.dialog.posted && R.dialog.prompt,
  duet: R.duet === true,
  duetLink: R.duetLink === true,
  save: S.onSent === 1 && S.offSent === 0,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R, S, errs: errs.slice(0, 3) }, null, 1));
await b.close();
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); process.exit(1); }
console.log("progress OK");
