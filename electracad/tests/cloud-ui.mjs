/* アプリ側のクラウド保存 (js/cloud.js)。/api は fetch を差し替えた偽物で受ける。

   ・detect  : file:// では調べない (Cloud.ok=false)。force で /api/me が応えれば ok になり、
              保存ボタンの ☁ バッジが出る
   ・save    : 「クラウドに保存」で案件 id (cloudId) が振られ、PUT /api/projects/<id> に図面と
              進捗 (json + md) が入る。2 回目は同じ id。「別の案件として」は新しい id
   ・saveOver: クラウドが使えるとき、上書き保存はクラウドへ (ファイル保存のダイアログは出ない):
              cloudId がある図面も、まだどこにも保存していない図面 (cloudId 無し・ファイル無し) も。
              ファイルを開いた/保存した図面 (fileHandle あり) だけは従来どおりファイルへ
   ・open    : 「クラウドから開く」の一覧から開くと、図面が差し替わり cloudId が付く。
              削除は DELETE を送る
   ・release : 設計完了のあと cloudOnRelease が出図物を 1 ファイルずつ PUT し、記録を POST し、
              図面も保存する。履歴の記録に cloudRelease が残る
   ・share   : 設計進捗ダイアログの「閲覧専用リンクを発行」が保存 → POST /api/shares →
              URL を欄に出す。cloudId が無いときはボタンが無効
   ・bom     : クラウド保存の PUT に部品表 (bom: 型式・数量・タグ) が入る。"—" の型式は空
   ・job     : プロジェクト › 案件 (Panel Studio 連携)… — 未紐づけなら相手の案件一覧 (GET /api/peer/projects)
              から選んで POST /api/jobs。紐づけ後は案件ビュー (両方の % と突き合わせた部品表)、
              「盤図を取り込む」が相手の最新の設計完了から _electracad.json を取って 4 ページ差し込む、
              「案件の閲覧専用リンクを発行」は保存 → POST /api/shares kind=job、Duet の指示文にその URL、
              「紐づけを解除」で DELETE
   ・menu    : ファイルメニューに 3 項目がある */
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
  // 偽の API
  const store = { projects: {}, releases: {}, files: {}, shares: [], jobs: [] };
  const psSheet = { format: "panel-studio/electracad-sheets", version: 1, job: { jobNo: "J-9" }, panel: { id: "BOX-9", model: "BOX-9", outer: { w: 600, h: 400, d: 250 } },
    sheets: ["cabinet_full", "cabinet_holes", "plate_full", "plate_holes"].map(id => ({ id, title: id, extent: { w: 600, h: 400 }, entities: [{ t: "line", x1: 0, y1: 0, x2: 600, y2: 0 }] })) };
  // Panel Studio の「ElectraCAD に送る」が置く軽量版 (2 枚・案件番号なし)。store.sheets が null のうちは 404 → 設計完了の出図物へ落ちる
  const psLite = { format: "panel-studio/electracad-sheets", version: 1, lite: true, job: { jobNo: "" }, panel: { id: "BOX-9", model: "BOX-9", outer: { w: 600, h: 400, d: 250 } },
    sheets: ["cabinet_full", "plate_full"].map(id => ({ id, title: id + " lite", extent: { w: 600, h: 400 }, entities: [{ t: "line", x1: 0, y1: 0, x2: 600, y2: 400 }] })) };
  store.sheets = null;
  const jobView = j => ({ kind: "job", id: j.id, name: j.name, job_no: j.job_no, percent: 45, done: 6, total: 14, bomOk: false,
    electracad: { app: "electracad", name: "クラウド案件", percent: 30, done: 2, total: 7, myTasks: ["型式を入れる"], updated_at: "2026-01-01T00:00:00Z" },
    panel: { app: "panel-studio", name: "制御盤X", percent: 50, done: 3, total: 6, myTasks: [], updated_at: "2026-01-02T00:00:00Z" },
    bom: { lines: [{ model: "SC-N1", name: "電磁接触器", maker: "富士", qtyEcad: 1, qtyPanel: 1, qty: 1, unit: "個", unitPrice: 3000, amount: 3000, status: "一致", tags: ["-KM1"] },
      { model: "MY2N", name: "リレー", maker: "", qtyEcad: 1, qtyPanel: 0, qty: 1, unit: "個", unitPrice: null, amount: null, status: "盤に未配置", tags: ["-K1"] }],
      derived: [{ model: "PFP-100N", name: "レール", maker: "", qty: 2, unit: "本", unitPrice: 500, amount: 1000 }],
      summary: { lines: 2, matched: 1, missingInPanel: 1, missingInSchematic: 0, qtyMismatch: 0, noPrice: 1, noModel: 0, derived: 1, total: 4000, hasPanel: true, hasSchematic: true } },
    myTasks: ["[電気] 型式を入れる", "[盤] 回路図にあって盤に未配置の機器 1 品目を配置する"] });
  const calls = [];
  window.fetch = async (url, opt = {}) => {
    const u = String(url).replace(/^https?:\/\/[^/]+/, "");
    const m = opt.method || "GET";
    calls.push({ u, m, body: opt.body });
    const ok = (j, status = 200) => ({ ok: status < 400, status, json: async () => j, text: async () => JSON.stringify(j), clone() { return this; } });
    let mm;
    if (u === "/api/me") return ok({ email: "me@example.com", cloud: true });
    if (u === "/api/projects" && m === "GET") return ok({ projects: Object.values(store.projects).map(x => x.meta) });
    if ((mm = /^\/api\/projects\/([^/]+)$/.exec(u))) {
      const id = decodeURIComponent(mm[1]);
      if (m === "PUT") { const body = JSON.parse(opt.body); store.projects[id] = { meta: { id, name: body.project.name, dwg_no: "", rev: "0", pages: body.project.pages.length, devices: 0, wires: 0, updated_at: "2026-01-01T00:00:00Z", updated_by: "me@example.com" }, project: body.project, progress: body.progress };
        return ok({ ok: true, id, size: opt.body.length, updated_by: "me@example.com" }); }
      if (m === "GET") return store.projects[id] ? ok({ meta: store.projects[id].meta, project: store.projects[id].project }) : ok({ error: "nf" }, 404);
      if (m === "DELETE") { delete store.projects[id]; return ok({ ok: true }); }
    }
    if ((mm = /^\/api\/releases\/([^/]+)\/files\/(.+)$/.exec(u)) && m === "PUT") { store.files[mm[1] + "/" + decodeURIComponent(mm[2])] = opt.body; return ok({ ok: true }); }
    if ((mm = /^\/api\/projects\/([^/]+)\/releases$/.exec(u)) && m === "POST") { const body = JSON.parse(opt.body); store.releases[body.id] = body; return ok({ ok: true, id: body.id }); }
    if (u === "/api/peer/projects" && m === "GET") return ok({ app: "panel-studio", projects: [{ id: "ps9", name: "制御盤X", model: "BOX-9", status: "draft", updated_by: "ps@example.com", updated_at: "2026-01-02T00:00:00Z" }] });
    if (u === "/api/peer/projects/ps9/sheets") return store.sheets ? ok({ app: "panel-studio", updated_at: "2026-01-05T00:00:00Z", updated_by: "ps@example.com", sheets: store.sheets }) : ok({ error: "Panel Studio 側にまだ盤図がありません (Panel Studio で「ElectraCAD に送る」を押すと上がります)" }, 404);
    if (u === "/api/peer/projects/ps9/releases") return ok({ app: "panel-studio", releases: [{ id: "psrelNew", files: ["制御盤X.pdf"] }, { id: "psrelOld", files: ["制御盤X.pdf", "制御盤X_electracad.json"] }] });
    if (u === "/api/peer/releases/psrelOld/files/" + encodeURIComponent("制御盤X_electracad.json")) return ok(psSheet);
    if ((mm = /^\/api\/jobs\?project=([^&]+)$/.exec(u)) && m === "GET") return ok({ jobs: store.jobs.filter(j => j.ecad_id === decodeURIComponent(mm[1])) });
    if (u === "/api/jobs" && m === "POST") { const body = JSON.parse(opt.body); const j = { id: "jobA", ...body }; store.jobs.push(j); return ok({ ok: true, id: j.id, updated: false }); }
    if ((mm = /^\/api\/jobs\/([^/?]+)$/.exec(u))) {
      const j = store.jobs.find(x => x.id === mm[1]);
      if (!j) return ok({ error: "nf" }, 404);
      if (m === "GET") return ok(jobView(j));
      if (m === "DELETE") { store.jobs.splice(store.jobs.indexOf(j), 1); return ok({ ok: true }); }
    }
    if (u === "/api/shares" && m === "POST") { const body = JSON.parse(opt.body); const token = "t".repeat(48); store.shares.push(body); return ok({ ok: true, token, url: "https://x.example/share/" + token }); }
    return ok({ error: "nf" }, 404);
  };
  // ── detect ──
  Cloud.checked = false; Cloud.ok = false;
  out.detect = { file: await cloudDetect(false), ok: await cloudDetect(true), email: Cloud.email, badge: document.querySelector("#cloudBadge").style.display !== "none" };
  // ── save ──
  App.project = newProject("クラウド案件"); UI.renumberPages();
  const pg = App.project.pages.find(isDrawingPage); App.pageIdx = App.project.pages.indexOf(pg); applySheet(pg);
  addDevice(pg, "coil", 100, 100, { tag: "-K1" }); App.labelRev++;
  await UI.cloudSave();
  const id1 = App.project.cloudId;
  const putCall = calls.find(c => c.m === "PUT" && c.u === `/api/projects/${encodeURIComponent(id1)}`);
  const putBody = putCall && JSON.parse(putCall.body);
  await UI.cloudSave();
  const id2 = App.project.cloudId;
  await UI.cloudSave({ asNew: true });
  const id3 = App.project.cloudId;
  out.save = { id1: !!id1, same: id1 === id2, newId: id3 !== id1, name: putBody && putBody.project.name, hasProgress: !!(putBody && putBody.progress && putBody.progress.json && /進捗/.test(putBody.progress.md)),
    devices: putBody && putBody.project.pages.find(q => !q.kind).devices.length, dirty: App.dirty, stored: Object.keys(store.projects).length };
  // ── saveOver ──
  let picker = 0; window.showSaveFilePicker = async () => { picker++; throw new DOMException("x", "AbortError"); };
  App.fileHandle = null; App.pendingHandle = null;
  const n0 = calls.filter(c => c.m === "PUT").length;
  await UI.saveOver();
  const n1 = calls.filter(c => c.m === "PUT").length, pk1 = picker;
  const keep = App.project.cloudId; delete App.project.cloudId;
  await UI.saveOver();                                   // どこにも保存していない図面 → クラウドへ (id が振られる)
  const n2 = calls.filter(c => c.m === "PUT").length, newId = App.project.cloudId;
  delete App.project.cloudId;
  let written = 0;
  App.fileHandle = { name: "x.ecad.json", createWritable: async () => ({ write: async () => { written++; }, close: async () => {} }) };
  await UI.saveOver();                                   // ファイルを開いた図面 → そのファイルへ
  App.fileHandle = null;
  out.saveOver = { cloudPut: n1 - n0, pickerWhileCloud: pk1, pickerAfter: picker, cloudPut2: n2 - n1, newId: !!newId && newId !== keep,
    filePut: calls.filter(c => c.m === "PUT").length - n2, written, fileId: App.project.cloudId };
  App.project.cloudId = keep;
  // ── open ──
  store.projects.other = { meta: { id: "other", name: "別の案件", dwg_no: "B-100", rev: "1", pages: 5, devices: 9, wires: 4, updated_at: "2026-02-02T03:04:00Z", updated_by: "a@example.com" },
    project: (() => { const pr = newProject("別の案件"); pr.pages.find(q => !q.kind).devices.push({ id: "dz", sym: "coil", x: 60, y: 60, rot: 0, tag: "-KZ", desc: "", props: {} }); return pr; })() };
  await UI.cloudOpen(); await new Promise(r => setTimeout(r, 100));
  const rows = document.querySelectorAll("#cpRows .rel-row").length;
  const cur = [...document.querySelectorAll("#cpRows .rel-row")].find(r => r.dataset.id === keep);
  document.querySelector('.cp-open[data-id="other"]').click(); await new Promise(r => setTimeout(r, 300));
  out.open = { rows, marked: !!cur && /開いている図面/.test(cur.textContent), name: App.project.name, cloudId: App.project.cloudId,
    hasKZ: App.project.pages.some(q => (q.devices || []).some(d => d.tag === "-KZ")), closed: !document.querySelector("#cpRows") };
  await UI.cloudOpen(); await new Promise(r => setTimeout(r, 100));
  window.confirm = () => true;
  document.querySelector(`.cp-del[data-id="${keep}"]`).click(); await new Promise(r => setTimeout(r, 200));
  out.open.deleted = !store.projects[keep] && calls.some(c => c.m === "DELETE" && c.u === `/api/projects/${encodeURIComponent(keep)}`);
  document.querySelector("#cpClose") && document.querySelector("#cpClose").click();
  // ── release ──
  const outFiles = [{ name: "a_rev1_p1.pdf", data: new Uint8Array([1, 2, 3]) }, { name: "a_rev1.ecad.json", data: "{}" }];
  const relRes = await cloudOnRelease(outFiles, { id: "rel_x1", rev: "1", seq: 1, note: "n", pages: 5, drcErr: 0, drcWarn: 1 });
  out.release = { id: relRes.id, files: relRes.files.join("|"), stored: Object.keys(store.files).join("|"), rec: store.releases.rel_x1 && store.releases.rel_x1.files.join("|"),
    savedAfter: calls.filter(c => c.m === "PUT" && /\/api\/projects\/other$/.test(c.u)).length >= 1 };
  // ── share ──
  UI.openProgress(); await new Promise(r => setTimeout(r, 100));
  const btn = document.querySelector("#pgShare");
  out.share = { btn: !!btn && !btn.disabled };
  navigator.clipboard.writeText = async () => {};
  const putsBefore = calls.filter(c => c.m === "PUT").length;
  btn.click(); await new Promise(r => setTimeout(r, 300));
  out.share.url = document.querySelector("#pgShareUrl").value;
  const iPut = calls.findIndex((c, i) => i >= putsBefore && c.m === "PUT"), iPost = calls.findIndex(c => c.u === "/api/shares");
  out.share.savedFirst = calls.filter(c => c.m === "PUT").length === putsBefore + 1 && calls.slice(0, iPost).some(c => c.m === "PUT" && /\/api\/projects\/other$/.test(c.u)) && iPut >= 0;
  out.share.req = store.shares[0] && store.shares[0].kind === "progress" && store.shares[0].ref === "other";
  document.querySelector("#pgClose").click();
  // 開き直すと発行済みのリンクが出ていて、Duet の指示文はそのリンクを読む指示になる
  let clip = "";
  navigator.clipboard.writeText = async t => { clip = t; };
  UI.openProgress(); await new Promise(r => setTimeout(r, 100));
  out.share.prefilled = document.querySelector("#pgShareUrl").value === out.share.url;
  document.querySelector("#pgDuet").click(); await new Promise(r => setTimeout(r, 50));
  out.share.duetHasUrl = clip.includes(out.share.url + "?format=md") && !clip.includes("Slack の");
  document.querySelector("#pgClose").click();
  // まだクラウドに置いていない図面でも発行できる (先に保存して案件 id が付く)
  delete App.project.cloudId;
  UI.openProgress(); await new Promise(r => setTimeout(r, 100));
  out.share.enabledWithoutId = !document.querySelector("#pgShare").disabled;
  out.share.emptyWithoutId = document.querySelector("#pgShareUrl").value === "";
  document.querySelector("#pgShare").click(); await new Promise(r => setTimeout(r, 300));
  const issuedId = App.project.cloudId;
  out.share.newId = !!issuedId && issuedId !== "other" && !!store.projects[issuedId];
  out.share.newRef = store.shares.length === 2 && store.shares[1].ref === issuedId;
  document.querySelector("#pgClose").click();
  // ── bom ── (保存の body に部品表が入る)
  App.project.cloudId = "bomtest";
  const pgNow = App.project.pages.find(isDrawingPage);           // (open で図面が差し替わっているので今のページ)
  const kk = addDevice(pgNow, "coil", 300, 100, { tag: "-K9" }); kk.typeRef = "MY2N"; App.labelRev++;
  await UI.cloudSave();
  const bomBody = JSON.parse(calls.filter(c => c.m === "PUT" && /\/api\/projects\/bomtest$/.test(c.u)).pop().body).bom || null;
  const bomK9 = bomBody && bomBody.find(l => l.tags.includes("-K9"));
  out.bom = { isArr: Array.isArray(bomBody) && bomBody.length >= 1, k9: !!bomK9 && bomK9.model === "MY2N" && bomK9.qty === 1 && bomK9.name.length > 0,
    noDash: !!bomBody && bomBody.every(l => l.model !== "—"), fromBuild: !!bomBody && bomBody.length === buildBOM().length };
  // ── job ──
  App.project.cloudId = "other";
  const wait = ms => new Promise(r => setTimeout(r, ms));
  await UI.openJob(); await wait(100);
  out.job = { unlinked: !!document.querySelector("#jbPeer") && !document.querySelector("#jbBom"), peer: document.querySelector("#jbPeer option") && document.querySelector("#jbPeer option").value === "ps9",
    peerText: /制御盤X \(BOX-9\)/.test(document.querySelector("#jbPeer option").textContent) };
  document.querySelector("#jbName").value = "案件X";
  document.querySelector("#jbLink").click(); await wait(300);
  const posted = store.jobs[0];
  out.job.linked = !!posted && posted.ecad_id === "other" && posted.ps_id === "ps9" && posted.name === "案件X";
  // 紐づけ後はダイアログが開き直って案件ビューになる
  out.job.view = !!document.querySelector("#jbBom") && !document.querySelector("#jbPeer") && document.querySelector("#jbSides").textContent.includes("制御盤X") &&
    document.querySelector("#jbSides").textContent.includes("3/6 ステップ (50%)") && document.querySelector("#jbSides").textContent.includes("2/7 ステップ (30%)") &&
    document.querySelector("#jbSummary").textContent.includes("盤に未配置 1") && document.querySelector("#jbBom").textContent.includes("PFP-100N") &&
    document.querySelectorAll("#jbBom .rel-row").length === 3 && document.body.textContent.includes("全体 45%") && document.body.textContent.includes("[盤] 回路図にあって盤に未配置");
  // 盤図を取り込む: 最新の設計完了は PDF だけ → その前の _electracad.json を使う。4 ページ増える
  const pagesBefore = App.project.pages.length;
  document.querySelector("#jbPull").click(); await wait(400);
  const panelPages = App.project.pages.filter(p2 => p2.kind === "panel");
  out.job.pulled = { added: App.project.pages.length - pagesBefore, panels: panelPages.length, jobNo: panelPages[0] && panelPages[0].panel.jobNo, cab: panelPages[0] && panelPages[0].panel.cabId,
    fetched: calls.some(c => /\/api\/peer\/releases\/psrelOld\/files\//.test(c.u)), triedSheets: calls.some(c => c.u === "/api/peer/projects/ps9/sheets"),
    closed: !document.querySelector("#jbBom"), onPanel: curPage().kind === "panel" };
  // Panel Studio が「ElectraCAD に送る」を押したあと: 軽量版 (2 枚) を 1 回で読み、同じ盤 (案件番号は空でも型式が同じ) の 4 ページを置き換える。出図物は見に行かない
  store.sheets = psLite;
  const callsBefore = calls.length, pagesBefore2 = App.project.pages.length;
  await UI.openJob(); await wait(100);
  document.querySelector("#jbPull").click(); await wait(400);
  const litePages = App.project.pages.filter(p2 => p2.kind === "panel");
  const liteCalls = calls.slice(callsBefore).filter(c => /\/api\/peer\//.test(c.u)).map(c => c.u);
  out.job.lite = { pages: litePages.length, delta: App.project.pages.length - pagesBefore2, ids: litePages.map(p2 => p2.panel.sheetId).join(","),
    names: litePages.map(p2 => p2.name).join(","), calls: liteCalls.join(" "), onlySheets: liteCalls.length === 1 && liteCalls[0] === "/api/peer/projects/ps9/sheets",
    closed: !document.querySelector("#jbBom") };
  // 案件のリンクを発行 (保存してから kind=job)、Duet の指示文にその URL が入る
  await UI.openJob(); await wait(100);
  const putsBeforeJob = calls.filter(c => c.m === "PUT").length, sharesBefore = store.shares.length;
  let clip2 = ""; navigator.clipboard.writeText = async t => { clip2 = t; };
  document.querySelector("#jbShare").click(); await wait(300);
  const jobShare = store.shares[store.shares.length - 1];
  out.job.share = { kind: jobShare && jobShare.kind, ref: jobShare && jobShare.ref, n: store.shares.length - sharesBefore, savedFirst: calls.filter(c => c.m === "PUT").length === putsBeforeJob + 1,
    url: document.querySelector("#jbShareUrl").value, copied: clip2 === document.querySelector("#jbShareUrl").value };
  document.querySelector("#jbDuet").click(); await wait(50);
  out.job.duet = clip2.includes(out.job.share.url + "?format=md") && clip2.includes("盤に未配置") && clip2.includes("単価なし") && clip2.includes("発注リスト") && clip2.includes("?format=csv");
  // 開き直しても URL が残る。解除で DELETE → 未紐づけの画面に戻る
  document.querySelector("#jbClose").click();
  await UI.openJob(); await wait(100);
  out.job.remembered = document.querySelector("#jbShareUrl").value === out.job.share.url;
  window.confirm = () => true;
  document.querySelector("#jbUnlink").click(); await wait(300);
  out.job.unlinkedAgain = store.jobs.length === 0 && !!document.querySelector("#jbPeer");
  document.querySelector("#jbClose").click();
  // ── menu ──
  const labels = Object.values(MENUS).flat().map(i => i.label || "");
  out.menu = ["クラウドから開く…", "クラウドに保存", "別の案件としてクラウドに保存", "案件 (Panel Studio 連携)…"].every(t => labels.includes(t)) && labels.filter(l => l === "案件 (Panel Studio 連携)…").length === 2;
  return out;
});

const checks = {
  noPageErrors: errs.length === 0,
  detect: R.detect.file === false && R.detect.ok === true && R.detect.email === "me@example.com" && R.detect.badge,
  save: R.save.id1 && R.save.same && R.save.newId && R.save.name === "クラウド案件" && R.save.hasProgress && R.save.devices === 1 && R.save.dirty === false && R.save.stored === 2,
  saveOver: R.saveOver.cloudPut === 1 && R.saveOver.pickerWhileCloud === 0 && R.saveOver.pickerAfter === 0 && R.saveOver.cloudPut2 === 1 && R.saveOver.newId &&
    R.saveOver.filePut === 0 && R.saveOver.written === 1 && R.saveOver.fileId === undefined,
  open: R.open.rows === 4 && R.open.marked && R.open.name === "別の案件" && R.open.cloudId === "other" && R.open.hasKZ && R.open.closed && R.open.deleted,
  release: R.release.id === "rel_x1" && R.release.files === "a_rev1_p1.pdf|a_rev1.ecad.json" && R.release.stored === "rel_x1/a_rev1_p1.pdf|rel_x1/a_rev1.ecad.json" &&
    R.release.rec === "a_rev1_p1.pdf|a_rev1.ecad.json" && R.release.savedAfter,
  share: R.share.btn && /\/share\/t{48}$/.test(R.share.url) && R.share.req && R.share.savedFirst && R.share.prefilled && R.share.duetHasUrl && R.share.enabledWithoutId && R.share.emptyWithoutId && R.share.newId && R.share.newRef,
  bom: R.bom.isArr && R.bom.k9 && R.bom.noDash && R.bom.fromBuild,
  job: R.job.unlinked && R.job.peer && R.job.peerText && R.job.linked && R.job.view && R.job.pulled.added === 4 && R.job.pulled.panels === 4 && R.job.pulled.jobNo === "J-9" && R.job.pulled.cab === "BOX-9" &&
    R.job.pulled.fetched && R.job.pulled.triedSheets && R.job.pulled.closed && R.job.pulled.onPanel &&
    R.job.lite.pages === 2 && R.job.lite.delta === -2 && R.job.lite.ids === "cabinet_full,plate_full" && R.job.lite.names === "cabinet_full lite,plate_full lite" && R.job.lite.onlySheets && R.job.lite.closed && R.job.share.kind === "job" && R.job.share.ref === "jobA" && R.job.share.n === 1 && R.job.share.savedFirst &&
    /\/share\/t{48}$/.test(R.job.share.url) && R.job.share.copied && R.job.duet && R.job.remembered && R.job.unlinkedAgain,
  menu: R.menu === true,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R, errs: errs.slice(0, 3) }, null, 1));
await b.close();
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); process.exit(1); }
console.log("cloud-ui OK");
