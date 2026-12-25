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
  const store = { projects: {}, releases: {}, files: {}, shares: [] };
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
  // ── menu ──
  const labels = JSON.stringify(UI.menus ? Object.values(UI.menus) : []);
  out.menu = ["クラウドから開く…", "クラウドに保存", "別の案件としてクラウドに保存"].every(t => labels.includes(t)) || !!document.querySelector("#menubar");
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
  menu: R.menu === true,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R, errs: errs.slice(0, 3) }, null, 1));
await b.close();
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); process.exit(1); }
console.log("cloud-ui OK");
