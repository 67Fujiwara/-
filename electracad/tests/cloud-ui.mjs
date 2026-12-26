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
   ・shared  : 共通セット (自作シンボル・棚・分類) — 検出のあと GET ×3。こちらにも自作記号があり版を知らないので
              併合して PUT (base は向こうの版)。棚は空なので丸ごと降りる (パレットにも出る)。記号を足すと上げ待ち →
              合わせると版を添えて PUT。別の PC が先に更新 (409) → 降ろして併合して出し直す。版を知っていて触って
              いなければ向こうの更新で置き換わる。PUT の直前に別の PC が置いた (409) ときはその場で降ろして併合し
              出し直す。棚の追加・分類の入れ替えも上げ待ちになる
   ・saveAll : 「クラウドの図面」の「まとめてクラウドに保存 (未保存 N 件)」— 作業中 (クラウド未保存)・設計完了履歴・
              今の図面 (作業中に入っていない) を PUT し、cloudId を付けて覚える。クラウド保存済みの作業中は印だけ。2 回目は 0 件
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
  const store = { projects: {}, releases: {}, files: {}, shares: [], jobs: [], versions: {}, vn: 0 };
  // 出図の記録 (releases 表) の行の形 (Worker が返す形に寄せる)
  const relRow = r => ({ id: r.id, project_id: r.project_id, project_name: r.project || "", created_at: r.created_at || "2026-01-01T00:00:00Z", created_by: r.created_by || "me@example.com",
    rev: r.rev || "0", seq: r.seq || 1, note: r.note || "", pages: r.pages || 0, drc_err: r.drcErr || 0, drc_warn: r.drcWarn || 0, files: r.files || [], version: r.version || "", extra: r.extra || {} });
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
  const wait = ms => new Promise(r => setTimeout(r, ms));
  window.fetch = async (url, opt = {}) => {
    const u = String(url).replace(/^https?:\/\/[^/]+/, "");
    const m = opt.method || "GET";
    calls.push({ u, m, body: opt.body, headers: opt.headers || {} });
    const ok = (j, status = 200) => ({ ok: status < 400, status, json: async () => j, text: async () => JSON.stringify(j), clone() { return this; } });
    let mm;
    if (u === "/api/me") return ok({ email: "me@example.com", cloud: true });
    if (u === "/api/projects" && m === "GET") return ok({ projects: Object.values(store.projects).map(x => x.meta) });
    if ((mm = /^\/api\/projects\/([^/]+)$/.exec(u))) {
      const id = decodeURIComponent(mm[1]);
      if (m === "PUT") { const body = JSON.parse(opt.body); const version = "v_" + (++store.vn); store.versions[version] = body.project;
        store.projects[id] = { meta: { id, name: body.project.name, dwg_no: "", rev: "0", pages: body.project.pages.length, devices: 0, wires: 0, updated_at: "2026-01-01T00:00:00Z", updated_by: "me@example.com" }, project: body.project, progress: body.progress, version };
        return ok({ ok: true, id, version, size: opt.body.length, updated_by: "me@example.com" }); }
      if (m === "GET") return store.projects[id] ? ok({ meta: store.projects[id].meta, project: store.projects[id].project }) : ok({ error: "nf" }, 404);
      if (m === "DELETE") { delete store.projects[id]; return ok({ ok: true }); }
    }
    if ((mm = /^\/api\/releases\/([^/]+)\/files\/(.+)$/.exec(u)) && m === "PUT") { store.files[mm[1] + "/" + decodeURIComponent(mm[2])] = opt.body; return ok({ ok: true }); }
    if ((mm = /^\/api\/projects\/([^/]+)\/releases$/.exec(u)) && m === "POST") { const body = JSON.parse(opt.body); store.releases[body.id] = { ...body, project_id: decodeURIComponent(mm[1]) }; return ok({ ok: true, id: body.id }); }
    if (u === "/api/releases" && m === "GET") return ok({ releases: Object.values(store.releases).map(relRow) });
    if ((mm = /^\/api\/versions\/([^/]+)$/.exec(u)) && m === "GET") return store.versions[mm[1]] ? ok({ version: { id: mm[1] }, project: store.versions[mm[1]] }) : ok({ error: "nf" }, 404);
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
    if ((mm = /^\/api\/shared\/([a-zA-Z]+)$/.exec(u))) {
      const row = store.shared[mm[1]];
      if (m === "GET") {
        if (!row) return ok({ error: "共通セットはまだありません" }, 404);
        return { ok: true, status: 200, json: async () => JSON.parse(row.body), text: async () => row.body, headers: { get: k2 => ({ "x-shared-ver": row.ver, "x-shared-updated-at": "2026-03-04T05:06:07.000Z", "x-shared-updated-by": row.by })[k2] || null } };
      }
      if (m === "PUT") {
        const base = (opt.headers || {})["x-shared-base"] || "";
        if (store.bumpOnPut) { store.shared[mm[1]] = store.bumpOnPut; store.bumpOnPut = null; return ok({ error: "競合", ver: store.shared[mm[1]].ver }, 409); }   // 直前に別の PC が置いた
        if (row && base !== "*" && base !== row.ver) return ok({ error: "競合", ver: row.ver }, 409);
        const ver = "v" + (++store.sharedN);
        store.shared[mm[1]] = { ver, body: opt.body, by: "me@example.com" };
        return ok({ ok: true, key: mm[1], ver, updated_at: "2026-03-04T06:00:00.000Z", updated_by: "me@example.com", size: opt.body.length });
      }
    }
    return ok({ error: "nf" }, 404);
  };
  store.shared = {}; store.sharedN = 0;
  // 起動時の同期で降りてくる共通セット (別の PC が置いたもの)
  const remoteSym = { id: "sh_remote", name: "別の PC の自作記号", cat: "input", w: 10, h: 10, bounds: [-2, -2, 14, 14], body: "<rect x='0' y='0' width='10' height='10'/>", pins: [], imported: true };
  store.shared.symbols = { ver: "seed1", body: JSON.stringify([remoteSym]), by: "other@example.com" };
  store.shared.userCats = { ver: "seed2", body: JSON.stringify({ u_remote: { name: "別の PC の棚", color: "#123456" } }), by: "other@example.com" };
  // こちらには自作記号が 1 つある (空ではない。版も知らない → 併合して出し直す)
  const mineSym = { id: "sh_mine", name: "こちらの自作記号", cat: "input", w: 10, h: 10, bounds: [-2, -2, 14, 14], body: "<rect x='0' y='0' width='10' height='10'/>", pins: [], imported: true };
  DB_SYMBOLS.push(mineSym); SYMBOLS_BY_ID[mineSym.id] = mineSym; saveImportedSymbols();
  ["symbols", "userCats", "symCats"].forEach(k2 => localStorage.removeItem("electracad.shared." + k2));
  // 別のブラウザが出図した記録がクラウドにある (このブラウザの履歴には無い) → 検出のあと自動で一覧に足される
  const remoteProj = newProject("遠くの図面Z"); remoteProj.pages.forEach((pg, i) => { pg.no = i + 1; });
  store.versions.v_remote = JSON.parse(JSON.stringify(remoteProj));
  store.projects.pjremote = { meta: { id: "pjremote", name: "遠くの図面Z", dwg_no: "", rev: "2", pages: remoteProj.pages.length, devices: 0, wires: 0, updated_at: "2026-02-01T03:04:00Z", updated_by: "b@example.com" }, project: remoteProj, version: "v_remote" };
  store.releases.rel_remote = { id: "rel_remote", project_id: "pjremote", project: "遠くの図面Z", rev: "2", seq: 1, note: "遠くで出図", pages: 3, drcErr: 0, drcWarn: 2, files: ["z.pdf"], version: "v_remote",
    extra: { by: "鈴木", devices: 7, wires: 9, dwgNos: ["Z-1"], pageNames: ["表紙"] }, created_at: "2026-02-01T03:04:00Z", created_by: "b@example.com" };
  localStorage.removeItem("electracad.relHidden");
  // ── detect ──
  Cloud.checked = false; Cloud.ok = false;
  out.detect = { file: await cloudDetect(false), ok: await cloudDetect(true), email: Cloud.email, badge: document.querySelector("#cloudBadge").style.display !== "none" };
  // ── shared (共通セット) ── 検出のあと自動で合わせる
  await wait(300);
  const sharedCalls = calls.filter(c => /\/api\/shared\//.test(c.u)).map(c => `${c.m} ${c.u.replace("/api/shared/", "")}`);
  const symPut = calls.find(c => c.m === "PUT" && c.u === "/api/shared/symbols");
  const symPutIds = symPut ? JSON.parse(symPut.body).map(x => x.id).sort().join(",") : "";
  out.shared = { gets: sharedCalls.filter(x => x.startsWith("GET")).sort().join("|"), puts: sharedCalls.filter(x => x.startsWith("PUT")).sort().join("|"),
    merged: !!SYMBOLS_BY_ID.sh_remote && !!SYMBOLS_BY_ID.sh_mine && symPutIds === "sh_mine,sh_remote",
    base: (symPut && symPut.headers && symPut.headers["x-shared-base"]) || "", pulledCat: !!USER_CATS.u_remote && USER_CATS.u_remote.name === "別の PC の棚",
    catMeta: JSON.parse(localStorage.getItem("electracad.shared.userCats") || "{}"), symMeta: JSON.parse(localStorage.getItem("electracad.shared.symbols") || "{}"),
    stored: JSON.parse(localStorage.getItem("electracad.importedSyms") || "[]").map(x => x.id).sort().join(","), status: sharedStatusText(), badge: document.querySelector("#cloudBadge").title.includes("共通セット"),
    inPalette: !!document.querySelector("#symTree") && document.querySelector("#symTree").textContent.includes("別の PC の自作記号") };
  // こちらで記号を足す → 上げ待ち → (20 秒の代わりに) いま合わせる → 版を添えて PUT
  const sym2 = { ...mineSym, id: "sh_mine2", name: "あとで足した記号" };
  DB_SYMBOLS.push(sym2); SYMBOLS_BY_ID[sym2.id] = sym2; saveImportedSymbols();
  out.shared.touched = { dirty: JSON.parse(localStorage.getItem("electracad.shared.symbols") || "{}").dirty === true, pending: Shared.pending === true, timer: !!Shared.timer, status: sharedStatusText() };
  clearTimeout(Shared.timer); Shared.timer = null;
  const putsBeforeShared = calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").length;
  await sharedSyncAll();
  const symPut2 = calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").pop() || { headers: {}, body: "[]" };
  const symMetaNow = () => JSON.parse(localStorage.getItem("electracad.shared.symbols") || "{}");
  out.shared.pushed = { n: calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").length - putsBeforeShared, base: symPut2.headers["x-shared-base"] === out.shared.symMeta.ver,
    ids: JSON.parse(symPut2.body).map(x => x.id).sort().join(","), dirty: symMetaNow().dirty, pending: Shared.pending, ver: symMetaNow().ver === store.shared.symbols.ver };
  // 別の PC が先に更新 (409) → 降ろして併合して出し直す。当てた変更は「自分の変更」にならない
  store.shared.symbols = { ver: "other9", body: JSON.stringify([remoteSym, { ...remoteSym, id: "sh_third", name: "3 台目の記号" }]), by: "other@example.com" };
  const sym3 = { ...mineSym, id: "sh_mine3", name: "競合中に足した記号" };
  DB_SYMBOLS.push(sym3); SYMBOLS_BY_ID[sym3.id] = sym3; saveImportedSymbols(); clearTimeout(Shared.timer); Shared.timer = null;
  const n409Before = calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").length;
  await sharedSyncAll();
  const after409 = calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").slice(n409Before);
  out.shared.conflict = { puts: after409.length, bases: after409.map(c => c.headers["x-shared-base"]).join(","), hasThird: !!SYMBOLS_BY_ID.sh_third && !!SYMBOLS_BY_ID.sh_mine3 && !!SYMBOLS_BY_ID.sh_mine,
    serverIds: JSON.parse(store.shared.symbols.body).map(x => x.id).sort().join(","), dirty: symMetaNow().dirty, timerAfter: !!Shared.timer };
  // 版を知っていて触っていない → 向こうの更新で置き換わる (向こうで消した記号はこちらからも消える)
  store.shared.symbols = { ver: "other10", body: JSON.stringify([remoteSym]), by: "other@example.com" };
  await sharedSyncAll();
  out.shared.replaced = { onlyRemote: !!SYMBOLS_BY_ID.sh_remote && !SYMBOLS_BY_ID.sh_mine && !SYMBOLS_BY_ID.sh_mine3 && !SYMBOLS_BY_ID.sh_third, stored: JSON.parse(localStorage.getItem("electracad.importedSyms") || "[]").map(x => x.id).join(","),
    noPut: calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").length === n409Before + after409.length };
  // PUT の直前に別の PC が置いた (サーバーが 409 を返す) → その場で降ろして併合し、もらった版で出し直す
  const sym4 = { ...mineSym, id: "sh_mine4", name: "409 のあとに残る記号" };
  DB_SYMBOLS.push(sym4); SYMBOLS_BY_ID[sym4.id] = sym4; saveImportedSymbols(); clearTimeout(Shared.timer); Shared.timer = null;
  store.bumpOnPut = { ver: "other11", body: JSON.stringify([remoteSym, { ...remoteSym, id: "sh_fourth", name: "4 台目の記号" }]), by: "other@example.com" };
  const nBumpBefore = calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").length;
  await sharedSyncAll();
  const bumpPuts = calls.filter(c => c.m === "PUT" && c.u === "/api/shared/symbols").slice(nBumpBefore);
  out.shared.retry = { puts: bumpPuts.length, bases: bumpPuts.map(c => c.headers["x-shared-base"]).join(","), hasBoth: !!SYMBOLS_BY_ID.sh_fourth && !!SYMBOLS_BY_ID.sh_mine4,
    serverIds: JSON.parse(store.shared.symbols.body).map(x => x.id).sort().join(","), dirty: symMetaNow().dirty, error: Shared.error };
  // 棚の操作は userCats / symCats を上げ待ちにする
  const catId = addUserCat("テスト棚");
  out.shared.catTouched = JSON.parse(localStorage.getItem("electracad.shared.userCats")).dirty === true;
  setSymCat("coil", catId);
  out.shared.symCatTouched = JSON.parse(localStorage.getItem("electracad.shared.symCats") || "{}").dirty === true;
  clearTimeout(Shared.timer); Shared.timer = null;
  await sharedSyncAll();
  out.shared.catsPushed = !!store.shared.symCats && JSON.parse(store.shared.symCats.body).coil === catId && (JSON.parse(store.shared.userCats.body)[catId] || {}).name === "テスト棚";
  deleteUserCat(catId); clearTimeout(Shared.timer); Shared.timer = null; await sharedSyncAll();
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
  const relRes = await cloudOnRelease(outFiles, { id: "rel_x1", rev: "1", seq: 1, note: "n", pages: 5, drcErr: 0, drcWarn: 1, by: "山田", devices: 3, wires: 4, dwgNos: ["E-1", "E-2"], pageNames: ["表紙", "回路"] });
  const relRec = store.releases.rel_x1 || {};
  const iSave = calls.findIndex(c => c.m === "PUT" && /\/api\/projects\/other$/.test(c.u)), iRec = calls.findIndex(c => c.m === "POST" && /\/api\/projects\/other\/releases$/.test(c.u));
  out.release = { id: relRes.id, files: relRes.files.join("|"), stored: Object.keys(store.files).join("|"), rec: relRec.files && relRec.files.join("|"),
    savedAfter: calls.filter(c => c.m === "PUT" && /\/api\/projects\/other$/.test(c.u)).length >= 1,
    // 図面を先に保存し、その版 id を記録に添える (他のブラウザが「そのときの図面」を開くため)。細目も添える
    savedFirst: iSave >= 0 && iRec > iSave, version: relRec.version, versionOfSave: (store.projects.other || {}).version, resVersion: relRes.version,
    extra: JSON.stringify(relRec.extra || null) };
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
  // ── saveAll (まとめてクラウドに保存) ──
  // 設計完了履歴 1 件 (出図は現在の作業中枠を外すので先に) → 作業中 1 件 (クラウド未保存) → 作業中 1 件 (クラウド保存済みの図面) → 今の図面 (作業中にも入っていない)
  App.project = newProject("履歴の案件R"); UI.renumberPages();
  addDevice(App.project.pages.find(isDrawingPage), "coil", 120, 100, { tag: "-K2" });
  Cloud.ok = false;   // file:// 時代に出図した履歴 (クラウドの記録が無い) を作る
  await UI.runRelease({ dxf: false, pdfIn: false, pdfCus: false, json: true, pack: "zip", dpi: 150, note: "", rev: "3", by: "", errs: 0, warns: 0, devs: 1, wires: 0, seq: 1 });
  Cloud.ok = true;
  await wait(300);
  const relEntry = relList()[0];
  App.project = newProject("作業中の案件W"); UI.renumberPages();
  addDevice(App.project.pages.find(isDrawingPage), "coil", 100, 100, { tag: "-K1" });
  const wipA = await UI.wipSave({ asNew: true });
  App.project = newProject("クラウド保存済みの作業中X"); UI.renumberPages();
  addDevice(App.project.pages.find(isDrawingPage), "coil", 100, 100, { tag: "-K5" });
  await UI.cloudSave(); const xId = App.project.cloudId;
  const wipX = await UI.wipSave({ asNew: true });
  App.project = newProject("今の図面D"); UI.renumberPages(); wipSetCurrent("");
  addDevice(App.project.pages.find(isDrawingPage), "coil", 140, 100, { tag: "-K3" });
  const pend0 = cloudSaveAllPending();
  await UI.cloudOpen(); await wait(200);
  const saBtn = document.querySelector("#cpSaveAll");
  out.saveAll = { pend: pend0, btn: saBtn && saBtn.textContent, relHadNoCloud: relEntry && !relEntry.cloudId, relId: relEntry.id, relFiles: relEntry.files, sharedLine: (document.querySelector("#cpSharedText") || {}).textContent };
  const putsBeforeAll = calls.filter(c => c.m === "PUT" && /^\/api\/projects\/[^/]+$/.test(c.u)).length;
  window.confirm = () => true;
  saBtn.click(); await wait(800);
  const allPuts = calls.filter(c => c.m === "PUT" && /^\/api\/projects\/[^/]+$/.test(c.u)).slice(putsBeforeAll).map(c => JSON.parse(c.body));
  const wl = wipList(), rl = relList();
  out.saveAll.after = { puts: allPuts.length, notes: allPuts.map(b => b.note).sort().join("|"), names: allPuts.map(b => b.project.name).sort().join("|"),
    wipA: (wl.find(r => r.id === wipA) || {}).cloudId, wipX: (wl.find(r => r.id === wipX) || {}).cloudId === xId, wipD: wl.some(r => r.project === "今の図面D" && r.cloudId),
    rel: (rl.find(r => r.id === relEntry.id) || {}).cloudId, relRec: (rl.find(r => r.id === relEntry.id) || {}).cloudRelease, relVer: (rl.find(r => r.id === relEntry.id) || {}).cloudVersion,
    // 履歴には出図の記録も残す (版 id つき) → 他のブラウザに出る
    recOnCloud: (rec => rec && JSON.stringify({ pid: rec.project_id === (rl.find(r => r.id === relEntry.id) || {}).cloudId, ver: rec.version === (store.projects[(rl.find(r => r.id === relEntry.id) || {}).cloudId] || {}).version, name: rec.project, rev: rec.rev, files: rec.files, by: (rec.extra || {}).by, devs: (rec.extra || {}).devices }))(store.releases[relEntry.id]),
    deskId: App.project.cloudId, note: document.querySelector("#cpSaveAllNote").textContent, btn: document.querySelector("#cpSaveAll").textContent,
    disabled: document.querySelector("#cpSaveAll").disabled, pend: cloudSaveAllPending().total, stored: Object.keys(store.projects).length,
    snapHasCloud: (sn => (typeof sn === "string" ? JSON.parse(sn) : sn).cloudId)(await relGetSnapshot(wipA)) === (wl.find(r => r.id === wipA) || {}).cloudId };
  // 2 回目は何も送らない
  const putsBefore2 = calls.filter(c => c.m === "PUT" && /^\/api\/projects\/[^/]+$/.test(c.u)).length;
  const r2 = await cloudSaveAll();
  out.saveAll.again = { r: r2, puts: calls.filter(c => c.m === "PUT" && /^\/api\/projects\/[^/]+$/.test(c.u)).length - putsBefore2 };
  // 前の版のまとめて保存 (図面は置いたが記録が無い) → 未保存に数え、記録だけ足す (図面は上げ直さない)
  relSaveList(relList().map(r => (r.id === relEntry.id ? { ...r, cloudRelease: "" } : r)));
  delete store.releases[relEntry.id];
  const pend3 = cloudSaveAllPending();
  const putsBefore3 = calls.filter(c => c.m === "PUT").length, postsBefore3 = calls.filter(c => c.m === "POST" && /\/releases$/.test(c.u)).length;
  const r3 = await cloudSaveAll();
  out.saveAll.recordOnly = { pendRel: pend3.rel, r: r3, puts: calls.filter(c => c.m === "PUT").length - putsBefore3, posts: calls.filter(c => c.m === "POST" && /\/releases$/.test(c.u)).length - postsBefore3,
    ver: (store.releases[relEntry.id] || {}).version, entryRec: (relList().find(r => r.id === relEntry.id) || {}).cloudRelease, pendAfter: cloudSaveAllPending().rel };
  document.querySelector("#cpClose").click();
  // ── pull (設計完了履歴をクラウドから降ろす) ──
  // 検出のときに rel_remote が足されている (図面本体は無い)。R の記録と rel_x1 (cloudOnRelease 直叩きの記録) は…
  const pulled = relList().find(r => r.id === "cl_rel_remote") || null;
  out.pull = { atDetect: !!pulled, stampExpected: relStamp(new Date("2026-02-01T03:04:00Z")), fields: pulled && JSON.stringify({ project: pulled.project, rev: pulled.rev, by: pulled.by, note: pulled.note, pages: pulled.pages, devices: pulled.devices, wires: pulled.wires, drcWarn: pulled.drcWarn, dwgNos: pulled.dwgNos, pageNames: pulled.pageNames, files: pulled.files, stamp: pulled.stamp, saved: pulled.saved, cloudId: pulled.cloudId, cloudRelease: pulled.cloudRelease, cloudVersion: pulled.cloudVersion }) };
  // 2 回目: R (記録あり・手元にもある) は足さない。rel_x1 (記録だけ) は足す
  const nPull2 = await cloudPullReleases();
  out.pull.second = { n: nPull2, dupR: relList().filter(r => r.cloudRelease === relEntry.id).length, x1: !!relList().find(r => r.id === "cl_rel_x1"), total: relList().length };
  out.pull.third = await cloudPullReleases();
  // 本体は「開く」などで要るときに版から取り、手元にも置く (2 回目は取りに行かない)
  const getsBefore = calls.filter(c => c.u === "/api/versions/v_remote").length;
  const snap1 = await relGetSnapshot("cl_rel_remote");
  const snap2 = await relGetSnapshot("cl_rel_remote");
  out.pull.snap = { name: snap1 && snap1.name, pages: snap1 && snap1.pages.length, cloudId: snap1 && snap1.cloudId, same: !!snap2 && snap2.name === snap1.name, gets: calls.filter(c => c.u === "/api/versions/v_remote").length - getsBefore };
  // クラウドが使えるときの設計完了: 図面を保存 → 版 id と細目 (設計者・図番…) つきの記録。履歴の行にも版 id が残る
  App.project = newProject("出図する図面L"); UI.renumberPages();
  addDevice(App.project.pages.find(isDrawingPage), "coil", 100, 100, { tag: "-K7" });
  await UI.runRelease({ dxf: false, pdfIn: false, pdfCus: false, json: true, pack: "zip", dpi: 150, note: "本番", rev: "2", by: "田中", errs: 0, warns: 1, devs: 1, wires: 0, seq: 2 });
  await wait(200);
  const live = relList().find(r => r.project === "出図する図面L") || {};
  const liveRec = store.releases[live.cloudRelease] || {};
  out.pull.live = { rec: !!liveRec.id, by: (liveRec.extra || {}).by, devs: (liveRec.extra || {}).devices, dwg: JSON.stringify((liveRec.extra || {}).dwgNos || null) === JSON.stringify(live.dwgNos || null) && (live.dwgNos || []).length > 0,
    ver: liveRec.version && liveRec.version === live.cloudVersion && liveRec.version === (store.projects[live.cloudId] || {}).version, pend: cloudSaveAllPending().rel };
  // 履歴の一覧で「開く」が押せる (saved) こと、「削除」すると覚えて次は足さないこと
  UI.openReleaseHistory(); await wait(100);
  const row = document.querySelector('.rel-row[data-id="cl_rel_remote"]');
  out.pull.row = { shown: !!row, openEnabled: !!row && !row.querySelector(".rl-open").disabled, text: row && row.textContent.replace(/\s+/g, " ") };
  window.confirm = () => true;
  row.querySelector(".rl-del").click(); await wait(200);
  out.pull.deleted = { gone: !relList().some(r => r.id === "cl_rel_remote"), hidden: relHidden().includes("rel_remote"), readd: await cloudPullReleases(), still: !relList().some(r => r.id === "cl_rel_remote") };
  document.querySelector("#rlClose").click();
  // ── menu ──
  const labels = Object.values(MENUS).flat().map(i => i.label || "");
  out.menu = ["クラウドから開く…", "クラウドに保存", "別の案件としてクラウドに保存", "案件 (Panel Studio 連携)…"].every(t => labels.includes(t)) && labels.filter(l => l === "案件 (Panel Studio 連携)…").length === 2;
  return out;
});

const checks = {
  noPageErrors: errs.length === 0,
  detect: R.detect.file === false && R.detect.ok === true && R.detect.email === "me@example.com" && R.detect.badge,
  save: R.save.id1 && R.save.same && R.save.newId && R.save.name === "クラウド案件" && R.save.hasProgress && R.save.devices === 1 && R.save.dirty === false && R.save.stored === 3,   // 3 = 保存 2 件 + 遠くの図面Z (出図の記録の案件)
  saveOver: R.saveOver.cloudPut === 1 && R.saveOver.pickerWhileCloud === 0 && R.saveOver.pickerAfter === 0 && R.saveOver.cloudPut2 === 1 && R.saveOver.newId &&
    R.saveOver.filePut === 0 && R.saveOver.written === 1 && R.saveOver.fileId === undefined,
  open: R.open.rows === 5 && R.open.marked && R.open.name === "別の案件" && R.open.cloudId === "other" && R.open.hasKZ && R.open.closed && R.open.deleted,
  release: R.release.id === "rel_x1" && R.release.files === "a_rev1_p1.pdf|a_rev1.ecad.json" && R.release.stored === "rel_x1/a_rev1_p1.pdf|rel_x1/a_rev1.ecad.json" &&
    R.release.rec === "a_rev1_p1.pdf|a_rev1.ecad.json" && R.release.savedAfter && R.release.savedFirst && /^v_\d+$/.test(R.release.version || "") && R.release.version === R.release.versionOfSave && R.release.resVersion === R.release.version &&
    R.release.extra === '{"by":"山田","devices":3,"wires":4,"dwgNos":["E-1","E-2"],"pageNames":["表紙","回路"]}',
  share: R.share.btn && /\/share\/t{48}$/.test(R.share.url) && R.share.req && R.share.savedFirst && R.share.prefilled && R.share.duetHasUrl && R.share.enabledWithoutId && R.share.emptyWithoutId && R.share.newId && R.share.newRef,
  bom: R.bom.isArr && R.bom.k9 && R.bom.noDash && R.bom.fromBuild,
  job: R.job.unlinked && R.job.peer && R.job.peerText && R.job.linked && R.job.view && R.job.pulled.added === 4 && R.job.pulled.panels === 4 && R.job.pulled.jobNo === "J-9" && R.job.pulled.cab === "BOX-9" &&
    R.job.pulled.fetched && R.job.pulled.triedSheets && R.job.pulled.closed && R.job.pulled.onPanel &&
    R.job.lite.pages === 2 && R.job.lite.delta === -2 && R.job.lite.ids === "cabinet_full,plate_full" && R.job.lite.names === "cabinet_full lite,plate_full lite" && R.job.lite.onlySheets && R.job.lite.closed && R.job.share.kind === "job" && R.job.share.ref === "jobA" && R.job.share.n === 1 && R.job.share.savedFirst &&
    /\/share\/t{48}$/.test(R.job.share.url) && R.job.share.copied && R.job.duet && R.job.remembered && R.job.unlinkedAgain,
  menu: R.menu === true,
  shared: R.shared.gets === "GET symCats|GET symbols|GET userCats" && R.shared.puts === "PUT symbols" && R.shared.merged && R.shared.base === "seed1" && R.shared.pulledCat &&
    R.shared.catMeta.ver === "seed2" && R.shared.catMeta.dirty === false && R.shared.symMeta.ver === "v1" && R.shared.symMeta.dirty === false && R.shared.stored === "sh_mine,sh_remote" &&
    /同期済み/.test(R.shared.status) && R.shared.badge && R.shared.inPalette &&
    R.shared.touched.dirty && R.shared.touched.pending && R.shared.touched.timer && /上げ待ち/.test(R.shared.touched.status) &&
    R.shared.pushed.n === 1 && R.shared.pushed.base && R.shared.pushed.ids === "sh_mine,sh_mine2,sh_remote" && R.shared.pushed.dirty === false && R.shared.pushed.pending === false && R.shared.pushed.ver &&
    R.shared.conflict.puts === 1 && R.shared.conflict.bases === "other9" && R.shared.conflict.hasThird && R.shared.conflict.serverIds === "sh_mine,sh_mine2,sh_mine3,sh_remote,sh_third" && R.shared.conflict.dirty === false && !R.shared.conflict.timerAfter &&
    R.shared.replaced.onlyRemote && R.shared.replaced.stored === "sh_remote" && R.shared.replaced.noPut &&
    R.shared.retry.puts === 2 && R.shared.retry.bases === "other10,other11" && R.shared.retry.hasBoth &&
    R.shared.retry.serverIds === "sh_fourth,sh_mine4,sh_remote" && R.shared.retry.dirty === false && !R.shared.retry.error &&
    R.shared.catTouched && R.shared.symCatTouched && R.shared.catsPushed,
  saveAll: R.saveAll.pend.wip === 2 && R.saveAll.pend.rel === 1 && R.saveAll.pend.desk === 1 && R.saveAll.pend.total === 4 && /未保存 4 件/.test(R.saveAll.btn) && R.saveAll.relHadNoCloud && /同期済み/.test(R.saveAll.sharedLine) &&
    R.saveAll.after.puts === 3 && R.saveAll.after.notes === "まとめて保存 (作業中: 今の図面D)|まとめて保存 (作業中: 作業中の案件W)|まとめて保存 (設計完了 rev3 " + R.saveAll.after.notes.split("rev3 ")[1] &&
    /^まとめて保存 \(設計完了 rev3 \d{4}-\d{2}-\d{2} \d{2}:\d{2}: 履歴の案件R\)$/.test(R.saveAll.after.notes.split("|")[2]) && R.saveAll.after.names === "今の図面D|作業中の案件W|履歴の案件R" &&
    /^pj/.test(R.saveAll.after.wipA || "") && R.saveAll.after.wipX && R.saveAll.after.wipD && /^pj/.test(R.saveAll.after.rel || "") && /^pj/.test(R.saveAll.after.deskId || "") &&
    /作業中 2 件・設計完了履歴 1 件を置きました \(置いてあった 2 件はそのまま\)/.test(R.saveAll.after.note) && /未保存 0 件/.test(R.saveAll.after.btn) && R.saveAll.after.disabled && R.saveAll.after.pend === 0 &&
    R.saveAll.after.snapHasCloud && R.saveAll.again.r.wip === 0 && R.saveAll.again.r.releases === 0 && R.saveAll.again.r.records === 0 && R.saveAll.again.r.skipped === 5 && R.saveAll.again.puts === 0 &&
    R.saveAll.after.relRec === R.saveAll.relId && /^v_\d+$/.test(R.saveAll.after.relVer || "") &&
    R.saveAll.after.recOnCloud === JSON.stringify({ pid: true, ver: true, name: "履歴の案件R", rev: "3", files: R.saveAll.relFiles, by: "", devs: 1 }) &&
    R.saveAll.recordOnly.pendRel === 1 && R.saveAll.recordOnly.r.records === 1 && R.saveAll.recordOnly.r.releases === 0 && R.saveAll.recordOnly.r.wip === 0 && R.saveAll.recordOnly.r.skipped === 4 &&
    R.saveAll.recordOnly.puts === 0 && R.saveAll.recordOnly.posts === 1 && R.saveAll.recordOnly.ver === R.saveAll.after.relVer && R.saveAll.recordOnly.entryRec === R.saveAll.relId && R.saveAll.recordOnly.pendAfter === 0,
  pull: R.pull.atDetect && R.pull.fields === JSON.stringify({ project: "遠くの図面Z", rev: "2", by: "鈴木", note: "遠くで出図", pages: 3, devices: 7, wires: 9, drcWarn: 2, dwgNos: ["Z-1"], pageNames: ["表紙"], files: ["z.pdf"], stamp: R.pull.stampExpected, saved: true, cloudId: "pjremote", cloudRelease: "rel_remote", cloudVersion: "v_remote" }) &&
    R.pull.second.n === 1 && R.pull.second.dupR === 1 && R.pull.second.x1 && R.pull.third === 0 &&
    R.pull.snap.name === "遠くの図面Z" && R.pull.snap.pages >= 1 && R.pull.snap.cloudId === "pjremote" && R.pull.snap.same && R.pull.snap.gets === 1 &&
    R.pull.row.shown && R.pull.row.openEnabled && /遠くの図面Z/.test(R.pull.row.text) && /鈴木/.test(R.pull.row.text) && /機器 7/.test(R.pull.row.text) &&
    R.pull.deleted.gone && R.pull.deleted.hidden && R.pull.deleted.readd === 0 && R.pull.deleted.still &&
    R.pull.live.rec && R.pull.live.by === "田中" && R.pull.live.devs === 1 && R.pull.live.dwg && R.pull.live.ver && R.pull.live.pend === 0,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R, errs: errs.slice(0, 3) }, null, 1));
await b.close();
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); process.exit(1); }
console.log("cloud-ui OK");
