/* ブラウザのデータを丸ごと引っ越す (js/migrate.js)。

   ・collect : 自作シンボル・設計完了履歴 (+ 図面本体)・作業中の図面 (+ 本体)・いまの図面 (自動保存)・
               設定 (electracad.* / ecad.*) が 1 つの JSON に入る。件数 (counts) が合う
   ・wipe    : localStorage と IndexedDB を空にして読み直すと、何も無い状態になる (前提の確認)
   ・restore : 空のブラウザへ読み込んで読み直すと、全部戻る: パレットの自作シンボル、履歴の一覧と図面本体、
               作業中の一覧と本体、いまの図面、設定。読み直しの直前の自動保存で潰されない (App._migrating)
   ・merge   : もう一度読み込んでも二重にならない (履歴・作業中・シンボルは id で突き合わせ、設定は無い項目だけ)。
               別のブラウザのデータ (別 id の履歴) を読み込むと足される
   ・stash   : いまの図面に中身があるとき、置き換えない選択では今の図面が残り、読み込んだ図面は「作業中」に入る
   ・reject  : format / version が違うファイルは断る
   ・ui      : プロジェクトメニューに項目があり、ダイアログに件数が出て、「書き出す」でファイルが落ちる */
import { chromium } from "playwright-core";
import fs from "fs";
// 書き出しに入る appVersion は js/engine.js の APP_VERSION と同じ (版を上げるたびにここを直さない)
const APP_VERSION_EXPECTED = +(/const APP_VERSION = (\d+);/.exec(fs.readFileSync(new URL("../js/engine.js", import.meta.url), "utf8")) || [])[1];
const b = await chromium.launch({
  executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1194/chrome-linux/chrome",
  args: ["--no-sandbox"],
});
const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
const errs = []; p.on("pageerror", e => errs.push(String(e)));
const url = `file://${new URL("../index.html", import.meta.url).pathname}`;
await p.goto(url);
await p.waitForTimeout(900);

const wait = ms => new Promise(r => setTimeout(r, ms));
const WIPE = async () => {
  await p.evaluate(async () => {
    App._migrating = true;                           // 読み直しの直前に自動保存が走って戻らないように
    localStorage.clear();
    await new Promise(res => { const rq = indexedDB.deleteDatabase("electracad"); rq.onsuccess = rq.onerror = rq.onblocked = () => res(); });
  });
  await p.reload(); await p.waitForTimeout(900);
};

// ── 元のブラウザ: いろいろ作る ──
const R = {};
R.src = await p.evaluate(async () => {
  const out = {};
  window.downloadFile = () => {};
  window.confirm = () => true;
  // 自作シンボル
  const sym = { id: "mig_sym1", name: "引っ越しテスト記号", cat: "inputs", w: 10, h: 10, bounds: [-2, -2, 14, 14],
    body: "<rect x='0' y='0' width='10' height='10'/>", pins: [], imported: true };
  DB_SYMBOLS.push(sym); SYMBOLS_BY_ID[sym.id] = sym; saveImportedSymbols();
  // 設定
  localStorage.setItem("electracad.zoomStep", "1.5");
  localStorage.setItem("ecad.progressShares", JSON.stringify({ pjA: "https://x/share/a" }));
  // 設計完了履歴 (先に出図する — 出図は現在の作業中枠を一覧から外すので、作業中はその後に作る)
  App.project = newProject("出図済みの案件B"); UI.renumberPages();
  addDevice(App.project.pages.find(isDrawingPage), "coil", 120, 100, { tag: "-K2" });
  await UI.runRelease({ dxf: false, pdfIn: false, pdfCus: false, json: true, pack: "zip", dpi: 150, note: "", rev: "0", by: "", errs: 0, warns: 0, devs: 1, wires: 0, seq: 1 });
  await new Promise(r => setTimeout(r, 300));
  const relId = relList()[0].id;
  // 作業中の図面
  App.project = newProject("作業中の案件A"); UI.renumberPages();
  addDevice(App.project.pages.find(isDrawingPage), "coil", 100, 100, { tag: "-K1" });
  const wipId = await UI.wipSave({ asNew: true });
  // いまの図面 (自動保存)
  App.project = newProject("いまの図面C"); UI.renumberPages();
  addDevice(App.project.pages.find(isDrawingPage), "coil", 140, 100, { tag: "-K3" });
  flushAutosave();
  await new Promise(r => setTimeout(r, 200));
  const data = await migCollect();
  window.__mig = data;
  out.ids = { wipId, relId };
  out.counts = data.counts;
  out.keys = Object.keys(data.localStorage).sort();
  out.snaps = Object.keys(data.snapshots).sort();
  out.hasWipSnap = typeof data.snapshots[wipId] === "string" && data.snapshots[wipId].includes("作業中の案件A");
  out.hasRelSnap = typeof data.snapshots[relId] === "string" && data.snapshots[relId].includes("出図済みの案件B");
  out.hasAuto = typeof data.snapshots.autosave === "string" && data.snapshots.autosave.includes("いまの図面C");
  out.format = data.format; out.from = data.from; out.appVersion = data.appVersion;
  out.json = JSON.stringify(data);
  return out;
});
const DATA = R.src.json; delete R.src.json;

// ── 空にして読み直す ──
await WIPE();
R.wiped = await p.evaluate(() => ({ syms: DB_SYMBOLS.filter(s => s.imported).length, rel: relList().length, wip: wipList().length,
  name: App.project.name, demo: App.project.demo === true, zoom: localStorage.getItem("electracad.zoomStep") }));

// ── 読み込む (空なので聞かずに自動で置き換え) ──
R.applied = await p.evaluate(async (text) => {
  const added = await migApply(JSON.parse(text), {});
  return { added, migrating: App._migrating === true };
}, DATA);
// 読み直しの直前の自動保存 (beforeunload → flushAutosave) で潰されないこと
await p.reload(); await p.waitForTimeout(900);
R.restored = await p.evaluate(async (ids) => {
  const sym = DB_SYMBOLS.find(s => s.id === "mig_sym1");
  const rel = relList().find(r => r.id === ids.relId);
  const wip = wipList().find(r => r.id === ids.wipId);
  const relSnap = await relGetSnapshot(ids.relId);
  const wipSnap = await relGetSnapshot(ids.wipId);
  return { sym: !!sym && sym.imported === true && sym.name === "引っ越しテスト記号", inPalette: !!SYMBOLS_BY_ID.mig_sym1,
    rel: !!rel && rel.project === "出図済みの案件B", relSnap: !!relSnap && relSnap.name === "出図済みの案件B",
    wip: !!wip && wip.project === "作業中の案件A", wipSnap: !!wipSnap && wipSnap.name === "作業中の案件A",
    project: App.project.name, dev: App.project.pages.some(pg => (pg.devices || []).some(d => d.tag === "-K3")),
    zoom: localStorage.getItem("electracad.zoomStep"), shares: localStorage.getItem("ecad.progressShares"), migrating: !!App._migrating };
}, R.src.ids);

// ── もう一度読み込んでも二重にならない。別 id の履歴は足される ──
R.merge = await p.evaluate(async (text) => {
  const again = await migApply(JSON.parse(text), { replaceCurrent: false });
  const n1 = { rel: relList().length, wip: wipList().length, syms: JSON.parse(localStorage.getItem("electracad.importedSyms")).length };
  const other = JSON.parse(text);
  const r0 = JSON.parse(other.localStorage["electracad.releases"])[0];
  other.localStorage["electracad.releases"] = JSON.stringify([{ ...r0, id: "rel_other", project: "別ブラウザの案件D" }]);
  other.snapshots = { rel_other: String(other.snapshots[r0.id] || "").replace("出図済みの案件B", "別ブラウザの案件D") };
  other.localStorage["ecad.progressShares"] = JSON.stringify({ pjA: "https://x/share/CHANGED", pjB: "https://x/share/b" });
  delete other.localStorage["electracad.project.v1"];
  const more = await migApply(other, { replaceCurrent: false });
  const relD = await relGetSnapshot("rel_other");
  // 同じ図面を読み込んでも作業中に入らない (今の図面そのもの / 既に作業中にある)
  const same = JSON.parse(text);
  same.snapshots.autosave = String(same.snapshots.autosave || "").replace("いまの図面C", "作業中の案件A");
  const dupA = await migApply(same, { replaceCurrent: false });
  return { again, n1, more, n2: relList().length, relD: !!relD && relD.name === "別ブラウザの案件D",
    shares: JSON.parse(localStorage.getItem("ecad.progressShares")), dupA, n3: wipList().length };
}, DATA);

// ── 今の図面に中身があるとき、置き換えない → 作業中へ ──
R.stash = await p.evaluate(async (text) => {
  const data = JSON.parse(text);
  data.snapshots.autosave = String(data.snapshots.autosave || "").replace("いまの図面C", "よそから来た図面E");
  const before = wipList().length;
  const added = await migApply(data, { replaceCurrent: false });
  const stashed = wipList().find(r => r.id.startsWith("wip_mig"));
  const snap = stashed && await relGetSnapshot(stashed.id);
  App._migrating = false;
  return { added, n: wipList().length - before, name: stashed && stashed.name, snap: !!snap && snap.name === "よそから来た図面E",
    cur: App.project.name, ls: (localStorage.getItem("electracad.project.v1") || "").includes("いまの図面C") };
}, DATA);
// 置き換える
R.replace = await p.evaluate(async (text) => {
  const data = JSON.parse(text);
  data.snapshots.autosave = String(data.snapshots.autosave || "").replace("いまの図面C", "置き換える図面F");
  const added = await migApply(data, { replaceCurrent: true });
  return { added, ls: (localStorage.getItem("electracad.project.v1") || "").includes("置き換える図面F") };
}, DATA);
await p.reload(); await p.waitForTimeout(900);
R.replaced = await p.evaluate(() => App.project.name);

// ── 断る ──
R.reject = await p.evaluate(async (text) => {
  const out = {};
  const d = JSON.parse(text);
  try { await migApply({ ...d, format: "other" }); out.fmt = "accepted"; } catch (e) { out.fmt = /format/.test(e.message); }
  try { await migApply({ ...d, version: 2 }); out.ver = "accepted"; } catch (e) { out.ver = /version/.test(e.message); }
  try { await migApply({ ...d, snapshots: null }); out.snap = "accepted"; } catch (e) { out.snap = /snapshots/.test(e.message); }
  out.notMigrating = !App._migrating;
  return out;
}, DATA);

// ── UI ──
R.ui = await p.evaluate(async () => {
  const labels = Object.values(MENUS).flat().map(i => i.label || "");
  const m = await UI.migrateData();
  await new Promise(r => setTimeout(r, 300));
  const txt = document.querySelector("#mgCounts").textContent;
  return { menu: labels.includes("ブラウザのデータを引っ越す (書き出し / 読み込み)…"), title: document.querySelector(".m-title").textContent,
    counts: txt, hasExport: !!document.querySelector("#mgExport"), hasImport: !!document.querySelector("#mgImport") && !!document.querySelector("#mgFile") };
});
R.download = await p.evaluate(async () => {
  const got = {};
  window.downloadFile = (name, content) => { got.name = name; got.content = content; };
  document.querySelector("#mgExport").click();
  await new Promise(r => setTimeout(r, 600));
  const dumped = JSON.parse(got.content);
  return { name: got.name, format: dumped.format, releases: dumped.counts.releases, toast: document.body.textContent.includes("書き出しました") };
});

const checks = {
  noPageErrors: errs.length === 0,
  collect: R.src.format === "electracad/browser-data" && R.src.from === "file" && R.src.appVersion === APP_VERSION_EXPECTED &&
    R.src.counts.symbols === 1 && R.src.counts.releases === 1 && R.src.counts.wips === 1 && R.src.counts.project === true && R.src.counts.projectName === "いまの図面C" &&
    R.src.keys.includes("electracad.importedSyms") && R.src.keys.includes("electracad.releases") && R.src.keys.includes("electracad.wip.list") &&
    R.src.keys.includes("electracad.zoomStep") && R.src.keys.includes("ecad.progressShares") &&
    R.src.hasWipSnap && R.src.hasRelSnap && R.src.hasAuto,
  wipe: R.wiped.syms === 0 && R.wiped.rel === 0 && R.wiped.wip === 0 && R.wiped.zoom === null && R.wiped.demo === true,
  restore: R.applied.migrating && R.applied.added.symbols === 1 && R.applied.added.releases === 1 && R.applied.added.wips === 1 && R.applied.added.project === true &&
    R.applied.added.snapshots === 2 && R.restored.sym && R.restored.inPalette && R.restored.rel && R.restored.relSnap && R.restored.wip && R.restored.wipSnap &&
    R.restored.project === "いまの図面C" && R.restored.dev && R.restored.zoom === "1.5" && R.restored.shares === JSON.stringify({ pjA: "https://x/share/a" }) && R.restored.migrating === false,
  merge: R.merge.again.symbols === 0 && R.merge.again.releases === 0 && R.merge.again.wips === 0 && R.merge.again.snapshots === 0 && R.merge.again.settings === 0 &&
    R.merge.n1.rel === 1 && R.merge.n1.wip === 1 && R.merge.n1.syms === 1 &&
    R.merge.more.releases === 1 && R.merge.more.snapshots === 1 && R.merge.more.settings === 1 && R.merge.n2 === 2 && R.merge.relD &&
    R.merge.shares.pjA === "https://x/share/a" && R.merge.shares.pjB === "https://x/share/b" && R.merge.dupA.wips === 0 && R.merge.n3 === 1,
  stash: R.stash.added.project === false && R.stash.added.wips === 1 && R.stash.n === 1 && R.stash.name === "いまの図面C (引っ越し前の図面)".replace("いまの図面C", "よそから来た図面E") &&
    R.stash.snap && R.stash.cur === "いまの図面C" && R.stash.ls,
  replace: R.replace.added.project === true && R.replace.ls && R.replaced === "置き換える図面F",
  reject: R.reject.fmt === true && R.reject.ver === true && R.reject.snap === true && R.reject.notMigrating,
  ui: R.ui.menu && R.ui.title === "ブラウザのデータを引っ越す" && /自作シンボル 1 件 \/ 設計完了履歴 2 件 \/ 作業中の図面 2 件/.test(R.ui.counts) && R.ui.hasExport && R.ui.hasImport &&
    /^ElectraCAD_ブラウザデータ_\d{4}-\d{2}-\d{2}\.json$/.test(R.download.name) && R.download.format === "electracad/browser-data" && R.download.releases === 2 && R.download.toast,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R: { ...R, src: { ...R.src, keys: undefined, snaps: undefined } }, errs: errs.slice(0, 3) }, null, 1));
await b.close();
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); process.exit(1); }
console.log("migrate OK");
