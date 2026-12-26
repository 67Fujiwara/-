/* クラウド側 (worker.js) の API を、wrangler dev のローカル実行 (D1/R2 のエミュレーション) に
   対して HTTP で確かめる。wrangler が無い環境では SKIP (exit 0)。
   wrangler の場所は環境変数 WRANGLER、無ければ node_modules/.bin/wrangler を探す。

   ・auth     : Access のメール (Cf-Access-Authenticated-User-Email) が無いと /api は 401。
               (ローカル開発では DEV_EMAIL 変数で代用できるが、このテストは変数なしで起動する)
   ・assets   : / はアプリ (index.html)、worker.js や tests/ は配信しない (.assetsignore)
   ・project  : PUT で保存 → 一覧・取得 (図面 JSON が同じ)・版が増える・進捗も保存される。
               名前/図番/規模はメタに入る。DELETE で一覧から消える (データは残る)
   ・versions : 版の一覧と、版 id での取得
   ・release  : 出図物を PUT (バイナリ) → 記録を POST → 一覧・取得・ファイルのダウンロード
   ・share    : 進捗と出図物の閲覧専用リンク。token で JSON / Markdown / HTML 一覧 / ファイルが読める。
               無効な token は 404。取り消すと読めない。不正なファイル名は 404
   ・bom      : PUT の body.bom が部品表として保存され GET /api/projects/<id>/bom で読める
   ・job      : Panel Studio (同じ D1 の ps_* 表。wrangler d1 execute で直接 seed) との案件の紐づけ。
               相手の案件一覧・出図物 (R2 の panel-studio/ 下) が /api/peer で読め、POST /api/jobs で
               紐づけ (同じ図面に 2 回目は更新)、案件ビューに両方の進捗と型式で突き合わせた部品表
               (一致 / 盤に未配置 / 回路図に無い / 数量不一致 / 派生部品、全角・ハイフン違いも同じ型式)、
               閲覧専用リンク kind=job が JSON / Markdown / CSV を返す。PUT で改名、DELETE で消える
   ・shared   : 共通セット (/api/shared/<key>): PUT → GET (本文 + 版ヘッダー) → 古い版からの PUT は 409 →
                新しい版で 200 → '*' で強制 → 一覧 → 不正な key / 無いもの / JSON でないもの / DELETE
   ・validate : 不正な id / ファイル名 (.. や /) は 400、知らない経路は 404 */
import { spawn, spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "..");
const candidates = [process.env.WRANGLER, path.join(root, "node_modules/.bin/wrangler"), path.join(root, "..", "node_modules/.bin/wrangler"),
  ...(process.env.WRANGLER_DIRS || "").split(":").filter(Boolean).map(d => path.join(d, "node_modules/.bin/wrangler"))].filter(Boolean);
const wr = candidates.find(p => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch (e) { return false; } });
if (!wr) { console.log("SKIP: wrangler が見つかりません (WRANGLER=/path/to/wrangler で指定)"); process.exit(0); }

const port = 8700 + Math.floor(Math.random() * 200);
const state = fs.mkdtempSync(path.join(os.tmpdir(), "ecad-wr-"));
const log = [];
const child = spawn(wr, ["dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", state],
  { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", d => log.push(String(d))); child.stderr.on("data", d => log.push(String(d)));
const base = `http://127.0.0.1:${port}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let up = false;
const AUTH = { "cf-access-authenticated-user-email": "tester@example.com" };
for (let i = 0; i < 60 && !up; i++) { await sleep(1500); try { const r = await fetch(base + "/api/me", { headers: AUTH }); up = r.status === 200; } catch (e) { /* まだ */ } }
if (!up) { child.kill("SIGTERM"); console.error("wrangler dev が起動しませんでした\n" + log.join("").slice(-2000)); process.exit(1); }

const J = async (p, opt = {}) => { const r = await fetch(base + p, { ...opt, headers: { ...AUTH, ...(opt.headers || {}) } }); let b = null; try { b = await r.clone().json(); } catch (e) { b = await r.text(); } return { s: r.status, b, r }; };
const put = (p, obj) => J(p, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(obj) });
const post = (p, obj) => J(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(obj) });
const R = {};
try {
  // ── auth ──
  R.me = (await J("/api/me")).b;
  R.noauth = { me: (await fetch(base + "/api/me")).status, list: (await fetch(base + "/api/projects")).status, assets: (await fetch(base + "/")).status };
  // ── assets ──
  R.assets = { index: (await fetch(base + "/")).status, html: /ElectraCAD/.test(await (await fetch(base + "/")).text()),
    worker: (await fetch(base + "/worker.js")).status, tests: (await fetch(base + "/tests/strips.mjs")).status, js: (await fetch(base + "/js/engine.js")).status };
  // ── project ──
  const proj = { name: "案件A", meta: { dwgNo: "B-010", rev: "2" }, pages: [{ id: "p1", devices: [{ id: "d1" }, { id: "d2" }], wires: [{ id: "w1" }] }, { id: "p2", devices: [], wires: [] }] };
  const prog = { json: { project: "案件A", percent: 40, steps: [] }, md: "*電気設計 進捗* — 案件A 40%" };
  const s1 = await put("/api/projects/pjtest1", { project: proj, progress: prog, note: "初回" });
  const list = (await J("/api/projects")).b.projects;
  const got = (await J("/api/projects/pjtest1")).b;
  proj.name = "案件A 改"; proj.pages[1].devices.push({ id: "d3" });
  const s2 = await put("/api/projects/pjtest1", { project: proj });
  const got2 = (await J("/api/projects/pjtest1")).b;
  const pg = (await J("/api/projects/pjtest1/progress")).b;
  R.project = { s1: s1.s, meta: list.find(p => p.id === "pjtest1"), same: JSON.stringify(got.project) === JSON.stringify({ ...proj, name: "案件A", pages: [proj.pages[0], { id: "p2", devices: [], wires: [] }] }),
    renamed: got2.meta.name === "案件A 改" && got2.meta.devices === 3 && got2.project.name === "案件A 改", by: s2.b.updated_by,
    progress: pg.progress && pg.progress.percent === 40 && /進捗/.test(pg.md), missing: (await J("/api/projects/nope")).s };
  // ── versions ──
  const vs = (await J("/api/projects/pjtest1/versions")).b.versions;
  const v0 = (await J(`/api/versions/${vs[vs.length - 1].id}`)).b;
  R.versions = { n: vs.length, note: vs[vs.length - 1].note, oldName: v0.project && v0.project.name };
  // ── delete ──
  await J("/api/projects/pjtest1", { method: "DELETE" });
  R.deleted = { listed: (await J("/api/projects")).b.projects.some(p => p.id === "pjtest1"), get: (await J("/api/projects/pjtest1")).s };
  await put("/api/projects/pjtest1", { project: proj });    // 復活 (同じ id で保存すれば戻る)
  R.deleted.revived = (await J("/api/projects")).b.projects.some(p => p.id === "pjtest1");
  // ── release ──
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 10, 1, 2, 3]);
  const up1 = await J("/api/releases/rel1/files/" + encodeURIComponent("案件A_rev2_p1.pdf"), { method: "PUT", body: pdf, headers: { "content-type": "application/pdf" } });
  const up2 = await J("/api/releases/rel1/files/bom.csv", { method: "PUT", body: "品名,型式\nMC,SC-N1", headers: { "content-type": "text/csv" } });
  const rel = await post("/api/projects/pjtest1/releases", { id: "rel1", project: "案件A 改", rev: "2", seq: 1, note: "初版", pages: 2, drcErr: 0, drcWarn: 3, files: ["案件A_rev2_p1.pdf", "bom.csv", "../evil", "a/b"] });
  const rl = (await J("/api/projects/pjtest1/releases")).b.releases;
  const f = await fetch(base + "/api/releases/rel1/files/" + encodeURIComponent("案件A_rev2_p1.pdf"), { headers: AUTH });
  await J("/api/releases/rel1/files/hidden.txt", { method: "PUT", body: "secret" });   // R2 にはあるが、出図の記録に無いファイル
  const fb = new Uint8Array(await f.arrayBuffer());
  // 版 id と細目つきの記録 (他のブラウザが「そのときの図面」を開き、一覧に細目を出すため)。版 id は英数字以外は捨てる
  const ver1 = s1.b.version;
  const rel2 = await post("/api/projects/pjtest1/releases", { id: "rel2", project: "案件A 改", rev: "3", seq: 1, note: "版つき", pages: 2, files: ["x.pdf"], version: ver1, extra: { by: "山田", devices: 3, wires: 4, dwgNos: ["E-1"], pageNames: ["表紙"] } });
  const rel3 = await post("/api/projects/pjtest1/releases", { id: "rel3", project: "x", rev: "1", files: [], version: "../bad id", extra: "not-an-object" });
  const gotR2 = (await J("/api/releases/rel2")).b.release, gotR3 = (await J("/api/releases/rel3")).b.release;
  const allRel = (await J("/api/releases")).b.releases;
  R.release = { up1: up1.s, up2: up2.s, rel: rel.s, n: rl.length, files: rl[0] && rl[0].files.join("|"), bytes: fb.length === pdf.length && fb[0] === 0x25 && fb[11] === 3,
    type: f.headers.get("content-type"), all: allRel.length >= 1, one: (await J("/api/releases/rel1")).b.release.rev,
    rel2: rel2.s, rel3: rel3.s, ver2: gotR2.version === ver1 && !!ver1, extra2: JSON.stringify(gotR2.extra), ver3: gotR3.version, extra3: JSON.stringify(gotR3.extra), oldVer: (await J("/api/releases/rel1")).b.release.version,
    listHasExtra: (allRel.find(x => x.id === "rel2") || {}).extra && allRel.find(x => x.id === "rel2").extra.by, inProject: (await J("/api/projects/pjtest1/releases")).b.releases.find(x => x.id === "rel2").version === ver1,
    verOpens: (await J(`/api/versions/${ver1}`)).b.project && (await J(`/api/versions/${ver1}`)).b.project.name === "案件A" };   // s1 のときの名前 (そのあと proj.name は「案件A 改」に変えている)
  // ── share ──
  const shP = (await post("/api/shares", { kind: "progress", ref: "pjtest1", days: 30 })).b;
  const shR = (await post("/api/shares", { kind: "release", ref: "rel1" })).b;
  const shOld = (await post("/api/shares", { kind: "progress", ref: "pjtest1", expires_at: "2000-01-01T00:00:00Z" })).b;
  const shBadExp = (await post("/api/shares", { kind: "progress", ref: "pjtest1", expires_at: "いつか" })).s;
  const pj = await J(`/share/${shP.token}`);
  const pm = await fetch(`${base}/share/${shP.token}?format=md`);
  const pm2 = await fetch(`${base}/share/${shP.token}`, { headers: { accept: "text/markdown" } });
  const rh = await fetch(`${base}/share/${shR.token}`);
  const rhText = await rh.text();
  const rf = await fetch(`${base}/share/${shR.token}/files/bom.csv`);
  const rbad = await fetch(`${base}/share/${shR.token}/files/` + encodeURIComponent("../secret"));
  const rhidden = await fetch(`${base}/share/${shR.token}/files/hidden.txt`);
  const expired = await fetch(`${base}/share/${shOld.token}`);
  const bad = await fetch(`${base}/share/deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef`);
  const listS = (await J("/api/shares")).b.shares;
  await J(`/api/shares/${shP.token}`, { method: "DELETE" });
  const revoked = await fetch(`${base}/share/${shP.token}`);
  R.share = { url: shP.url.endsWith("/share/" + shP.token), tokenLen: shP.token.length, pj: pj.s === 200 && pj.b.progress.percent === 40,
    md: pm.status === 200 && /進捗/.test(await pm.text()) && (pm.headers.get("content-type") || "").includes("markdown"), mdAccept: (pm2.headers.get("content-type") || "").includes("markdown"),
    html: rh.status === 200 && /案件A 改/.test(rhText) && /bom\.csv/.test(rhText) && (rh.headers.get("content-type") || "").includes("html"),
    file: rf.status === 200 && /SC-N1/.test(await rf.text()), rbad: rbad.status, rhidden: rhidden.status, expired: expired.status, badExp: shBadExp, bad: bad.status, listed: listS.length >= 2, revoked: revoked.status };
  // ── bom ──
  const ecadBom = [{ name: "電磁接触器", model: "SC-N1", qty: 2, tags: ["-KM1", "-KM2"] }, { name: "リレー", model: "MY2N-D2 DC24", qty: 3, tags: ["-K1", "-K2", "-K3"] },
    { name: "配線用遮断器", model: "BW32AAG-3P010", qty: 1, tags: ["-QF1"] }, { name: "端子", model: "", qty: 4, tags: ["-X1"] },
    { name: "パワーリレー", model: "G7T-1122S", qty: 1, tags: ["-K5"] }];
  const sb = await put("/api/projects/pjtest1", { project: proj, bom: ecadBom });
  const gb = await J("/api/projects/pjtest1/bom");
  R.bom = { s: sb.s, n: gb.b.bom && gb.b.bom.length === 5, by: gb.b.updated_by, missing: (await J("/api/projects/pjx/bom")).s };
  // ── job ── (Panel Studio 側の表と R2 を直接 seed する: 同じ D1 / R2 を 2 つの Worker が使う)
  const psProg = JSON.stringify({ project: "制御盤A", percent: 50, done: 3, total: 6, steps: [{ name: "盤サイズ", ok: true }], myTasks: ["ダクトを置く"] });
  const psBom = JSON.stringify([{ model: "SC-N1", maker: "富士電機", name: "電磁接触器", qty: 2, unit: "個", source: "device", unitPrice: 3200, amount: 6400 },
    { model: "ＭＹ２Ｎ－Ｄ２　ＤＣ２４", maker: "オムロン", name: "リレー", qty: 2, unit: "個", source: "device" },
    { model: "PFP-100N", maker: "オムロン", name: "DIN レール", qty: 3, unit: "本", source: "derived", unitPrice: 500, amount: 1500 },
    { model: "S8VK-G06024", maker: "オムロン", name: "電源", qty: 1, unit: "個", source: "device", unitPrice: 9000, amount: 9000 },
    { model: "G7T-1122S + P7TF-05", maker: "オムロン", name: "パワーリレー (ソケット付)", qty: 1, unit: "個", source: "device", unitPrice: 800, amount: 800 }]);
  const seed = [
    `INSERT INTO ps_projects (id,name,model,status,owner,created_at,updated_at,updated_by,items) VALUES ('ps1','制御盤A','BOX-600','draft','ps@example.com','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','ps@example.com',7)`,
    `INSERT INTO ps_progress (project_id,updated_at,updated_by,json,md) VALUES ('ps1','2026-01-02T00:00:00Z','ps@example.com','${psProg.replace(/'/g, "''")}','*盤設計 進捗*')`,
    `INSERT INTO ps_boms (project_id,updated_at,updated_by,json) VALUES ('ps1','2026-01-02T00:00:00Z','ps@example.com','${psBom.replace(/'/g, "''")}')`,
    `INSERT INTO ps_releases (id,project_id,project_name,created_at,created_by,job_no,files) VALUES ('psrel1','ps1','制御盤A','2026-01-03T00:00:00Z','ps@example.com','J-1','["制御盤A_electracad.json","制御盤A.pdf"]')`,
    `INSERT INTO ps_sheets (project_id,updated_at,updated_by,json) VALUES ('ps1','2026-01-04T00:00:00Z','ps@example.com','${JSON.stringify({ format: "panel-studio/electracad-sheets", version: 1, lite: true, job: { jobNo: "" }, panel: { model: "BOX-600" },
      sheets: [{ id: "cabinet_full", extent: { w: 600, h: 800 }, entities: [] }, { id: "plate_full", extent: { w: 540, h: 740 }, entities: [] }] }).replace(/'/g, "''")}')`,
  ].join("; ");
  const d1 = spawnSync(wr, ["d1", "execute", "db_d1", "--local", "--persist-to", state, "--command", seed], { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, encoding: "utf8" });
  const sheet = { format: "panel-studio/electracad-sheets", version: 1, job: { jobNo: "J-1" }, panel: { id: "BOX-600", model: "BOX-600", outer: { w: 600, h: 400, d: 250 } },
    sheets: ["cabinet_full", "cabinet_holes", "plate_full", "plate_holes"].map(id => ({ id, title: id, extent: { w: 600, h: 400 }, entities: [] })) };
  const tmpJson = path.join(state, "sheet.json"); fs.writeFileSync(tmpJson, JSON.stringify(sheet));
  const r2 = spawnSync(wr, ["r2", "object", "put", "electracad-files/panel-studio/releases/psrel1/制御盤A_electracad.json", "--local", "--persist-to", state, "--file", tmpJson, "--content-type", "application/json"],
    { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, encoding: "utf8" });
  R.seed = { d1: d1.status, r2: r2.status, err: (d1.stderr || "").slice(-300) + (r2.stderr || "").slice(-300) };
  const peers = (await J("/api/peer/projects")).b;
  const j1 = await post("/api/jobs", { ecad_id: "pjtest1", ps_id: "ps1", name: "案件A", job_no: "J-1" });
  const j2 = await post("/api/jobs", { ecad_id: "pjtest1", ps_id: "ps1" });                      // 同じ図面 → 更新
  const jl = (await J("/api/jobs?project=pjtest1")).b.jobs;
  const jv = (await J(`/api/jobs/${j1.b.id}`)).b;
  const bomCsv = await fetch(`${base}/api/jobs/${j1.b.id}/bom?format=csv`, { headers: AUTH });
  const line = model => jv.bom && jv.bom.lines.find(l => l.model === model);
  const prel = (await J("/api/peer/projects/ps1/releases")).b.releases;
  const pfile = await J("/api/peer/releases/psrel1/files/" + encodeURIComponent("制御盤A_electracad.json"));
  const pbom = (await J("/api/peer/projects/ps1/bom")).b;
  const psheets = await J("/api/peer/projects/ps1/sheets");       // 「ElectraCAD に送る」で置かれた軽量版を 1 回で読む
  const psheetsNone = await J("/api/peer/projects/psnone/sheets");
  const shJ = (await post("/api/shares", { kind: "job", ref: j1.b.id, days: 30 })).b;
  const sj = await J(`/share/${shJ.token}`);
  const sjm = await fetch(`${base}/share/${shJ.token}?format=md`); const sjmText = await sjm.text();
  const sjc = await fetch(`${base}/share/${shJ.token}?format=csv`); const sjcText = await sjc.text();
  const ren = await J(`/api/jobs/${j1.b.id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "案件A 改", job_no: "J-1R" }) });
  const jv2 = (await J(`/api/jobs/${j1.b.id}`)).b;
  await J(`/api/jobs/${j1.b.id}`, { method: "DELETE" });
  R.job = { peers: peers.app === "panel-studio" && peers.projects.length === 1 && peers.projects[0].id === "ps1" && peers.projects[0].model === "BOX-600",
    created: j1.s === 200 && j1.b.updated === false, updated: j2.s === 200 && j2.b.updated === true && j2.b.id === j1.b.id,
    listed: jl.length === 1 && jl[0].ps_name === "制御盤A" && jl[0].ecad_name === "案件A 改" && jl[0].name === "案件A",
    view: jv.kind === "job" && jv.electracad && jv.electracad.percent === 40 && jv.panel && jv.panel.percent === 50 && jv.panel.name === "制御盤A" && jv.electracad.bomLines === 5,
    tasks: jv.myTasks && jv.myTasks.some(t => /\[盤\] ダクトを置く/.test(t)) && jv.myTasks.some(t => /盤に未配置の機器 1 品目/.test(t)) && jv.myTasks.some(t => /回路図に無い機器 1 品目/.test(t)) &&
      jv.myTasks.some(t => /数量が合わない 1 品目/.test(t)) && jv.myTasks.some(t => /単価の無い 2 品目/.test(t)) && jv.myTasks.some(t => /型式の無い部品 1 行/.test(t)),
    sum: jv.bom && jv.bom.summary.lines === 5 && jv.bom.summary.matched === 2 && jv.bom.summary.missingInPanel === 1 && jv.bom.summary.missingInSchematic === 1 && jv.bom.summary.qtyMismatch === 1 &&
      jv.bom.summary.derived === 1 && jv.bom.summary.noModel === 1 && jv.bom.summary.total === 6400 + 1500 + 9000 + 800 && jv.bom.summary.hasPanel && jv.bom.summary.hasSchematic,
    lines: line("SC-N1") && line("SC-N1").status === "一致" && line("SC-N1").amount === 6400 && line("SC-N1").maker === "富士電機" && line("SC-N1").tags.join() === "-KM1,-KM2" &&
      line("MY2N-D2 DC24") && line("MY2N-D2 DC24").status === "数量不一致" && line("MY2N-D2 DC24").qtyEcad === 3 && line("MY2N-D2 DC24").qtyPanel === 2 && line("MY2N-D2 DC24").maker === "オムロン" &&
      line("BW32AAG-3P010") && line("BW32AAG-3P010").status === "盤に未配置" && line("S8VK-G06024") && line("S8VK-G06024").status === "回路図に無い" && jv.bom.derived[0].model === "PFP-100N" &&
      line("G7T-1122S") && line("G7T-1122S").status === "一致" && line("G7T-1122S").qtyPanel === 1 && line("G7T-1122S").amount === 800,   // 組み合わせ型式 (本体 + ソケット) は本体に当たる
    pct: jv.total === 7 + 6 + 1 && jv.done === jv.electracad.done + 3 && jv.percent === Math.round(jv.done / 14 * 100) && jv.bomOk === false,
    csv: bomCsv.status === 200 && /text\/csv/.test(bomCsv.headers.get("content-type") || "") && /型式,品名/.test(await bomCsv.text()),
    prel: prel && prel.length === 1 && prel[0].files.includes("制御盤A_electracad.json"), pfile: pfile.s === 200 && pfile.b.format === "panel-studio/electracad-sheets" && pfile.b.sheets.length === 4,
    pfileHidden: (await J("/api/peer/releases/psrel1/files/" + encodeURIComponent("制御盤A.dxf"))).s === 404, pbom: pbom.app === "panel-studio" && pbom.bom.length === 5,
    psheets: psheets.s === 200 && psheets.b.app === "panel-studio" && psheets.b.updated_at === "2026-01-04T00:00:00Z" && psheets.b.sheets.lite === true && psheets.b.sheets.sheets.length === 2 && psheets.b.sheets.sheets[1].id === "plate_full",
    psheetsNone: psheetsNone.s === 404 && /ElectraCAD に送る/.test(psheetsNone.b.error || ""),
    share: sj.s === 200 && sj.b.kind === "job" && sj.b.panel.percent === 50 && sj.b.bom.summary.matched === 2 && /案件 進捗/.test(sj.b.md),
    shareMd: sjm.status === 200 && /markdown/.test(sjm.headers.get("content-type") || "") && /\*案件 進捗\* — 案件A \(J-1\)/.test(sjmText) && /盤に未配置: BW32AAG-3P010×1/.test(sjmText) && /回路図に無い 1/.test(sjmText) && /次にやること/.test(sjmText),
    shareCsv: sjc.status === 200 && /^\ufeff?型式,/.test(sjcText) && /"SC-N1","電磁接触器","富士電機",2,"個",3200,6400,2,2,"一致","-KM1 -KM2"/.test(sjcText.replace(/"(\d+)"/g, "$1")) && /派生部品 \(盤\)/.test(sjcText),
    renamed: ren.s === 200 && jv2.name === "案件A 改" && jv2.job_no === "J-1R", deleted: (await J(`/api/jobs/${j1.b.id}`)).s === 404,
    badPost: (await post("/api/jobs", { name: "x" })).s === 400 && (await post("/api/jobs", { ecad_id: "bad id" })).s === 400, noJob: (await J("/api/jobs/nope")).s === 404,
    noPeerBom: (await J("/api/peer/projects/nope/bom")).s === 404 };
  // ── shared (共通セット: 自作シンボル・棚) ──
  const syms = [{ id: "imp_a", name: "自作A", imported: true, paths: [] }];
  const sp1 = await put("/api/shared/symbols", syms);
  const sg1 = await J("/api/shared/symbols");
  const spOther = await J("/api/shared/symbols", { method: "PUT", headers: { "content-type": "application/json", "x-shared-base": sp1.b.ver }, body: JSON.stringify([...syms, { id: "imp_b", name: "自作B", imported: true }]) });
  const spStale = await J("/api/shared/symbols", { method: "PUT", headers: { "content-type": "application/json", "x-shared-base": sp1.b.ver }, body: JSON.stringify(syms) });
  const spNoBase = await put("/api/shared/symbols", syms);
  const spOk = await J("/api/shared/symbols", { method: "PUT", headers: { "content-type": "application/json", "x-shared-base": spOther.b.ver }, body: JSON.stringify(syms) });
  const spForce = await J("/api/shared/symbols", { method: "PUT", headers: { "content-type": "application/json", "x-shared-base": "*" }, body: JSON.stringify(syms) });
  const cats = await put("/api/shared/userCats", { myCat: { name: "自分の棚", color: "#123" } });
  const slist = await J("/api/shared");
  const symBytes = Buffer.byteLength(JSON.stringify(syms));   // サーバーはバイト数で数える (日本語は 3 バイト)
  R.shared = { s1: sp1.s, ver: sp1.b.ver, by: sp1.b.updated_by, size: sp1.b.size === symBytes,
    get: sg1.s === 200 && JSON.stringify(sg1.b) === JSON.stringify(syms) && sg1.r.headers.get("x-shared-ver") === sp1.b.ver && sg1.r.headers.get("x-shared-updated-by") === "tester@example.com" && sg1.r.headers.get("x-shared-size") === String(symBytes),
    other: spOther.s, stale: spStale.s, staleVer: spStale.b.ver === spOther.b.ver && /競合/.test(spStale.b.error), noBase: spNoBase.s, ok: spOk.s === 200 && spOk.b.ver !== spOther.b.ver, force: spForce.s,
    cats: cats.s, list: (slist.b.shared || []).map(r => r.key).join(","), badKey: (await J("/api/shared/Bad%20Key")).s, missing: (await J("/api/shared/symCats")).s,
    notJson: (await J("/api/shared/symCats", { method: "PUT", headers: { "content-type": "text/plain" }, body: "hello" })).s,
    del: (await J("/api/shared/userCats", { method: "DELETE" })).s, gone: (await J("/api/shared/userCats")).s };
  // ── validate ──
  R.validate = { badId: (await put("/api/projects/bad%20id", { project: proj })).s, noProj: (await put("/api/projects/pjx", { nope: 1 })).s,
    badFile: (await J("/api/releases/rel1/files/" + encodeURIComponent("a/b"), { method: "PUT", body: "x" })).s,
    unknown: (await J("/api/nothing")).s, badShare: (await post("/api/shares", { kind: "x", ref: "pjtest1" })).s };
} finally {
  child.kill("SIGTERM");
  await sleep(500);
  try { fs.rmSync(state, { recursive: true, force: true }); } catch (e) { /* 無視 */ }
}

const checks = {
  me: R.me && R.me.cloud === true && R.me.email === "tester@example.com" && R.noauth.me === 401 && R.noauth.list === 401 && R.noauth.assets === 200,
  assets: R.assets.index === 200 && R.assets.html && R.assets.worker === 404 && R.assets.tests === 404 && R.assets.js === 200,
  project: R.project.s1 === 200 && R.project.meta && R.project.meta.name === "案件A" && R.project.meta.dwg_no === "B-010" && R.project.meta.rev === "2" &&
    R.project.meta.pages === 2 && R.project.meta.devices === 2 && R.project.meta.wires === 1 && R.project.meta.owner === "tester@example.com" &&
    R.project.same && R.project.renamed && R.project.by === "tester@example.com" && R.project.progress && R.project.missing === 404,
  versions: R.versions.n === 2 && R.versions.note === "初回" && R.versions.oldName === "案件A",
  deleted: R.deleted.listed === false && R.deleted.get === 404 && R.deleted.revived === true,
  release: R.release.up1 === 200 && R.release.up2 === 200 && R.release.rel === 200 && R.release.n === 1 && R.release.files === "案件A_rev2_p1.pdf|bom.csv" &&
    R.release.bytes && /pdf/.test(R.release.type) && R.release.all && R.release.one === "2" &&
    R.release.rel2 === 200 && R.release.rel3 === 200 && R.release.ver2 && R.release.extra2 === '{"by":"山田","devices":3,"wires":4,"dwgNos":["E-1"],"pageNames":["表紙"]}' &&
    R.release.ver3 === "" && R.release.extra3 === "{}" && R.release.oldVer === "" && R.release.listHasExtra === "山田" && R.release.inProject && R.release.verOpens,
  share: R.share.url && R.share.tokenLen === 48 && R.share.pj && R.share.md && R.share.mdAccept && R.share.html && R.share.file && R.share.rbad === 404 &&
    R.share.rhidden === 404 && R.share.expired === 410 && R.share.badExp === 400 && R.share.bad === 404 && R.share.listed && R.share.revoked === 404,
  bom: R.bom.s === 200 && R.bom.n === true && R.bom.by === "tester@example.com" && R.bom.missing === 404,
  seed: R.seed.d1 === 0 && R.seed.r2 === 0,
  job: Object.values(R.job).every(v => v === true),
  shared: R.shared.s1 === 200 && /^[a-f0-9]{32}$/.test(R.shared.ver) && R.shared.by === "tester@example.com" && R.shared.size && R.shared.get && R.shared.other === 200 &&
    R.shared.stale === 409 && R.shared.staleVer && R.shared.noBase === 409 && R.shared.ok && R.shared.force === 200 && R.shared.cats === 200 && R.shared.list === "symbols,userCats" &&
    R.shared.badKey === 400 && R.shared.missing === 404 && R.shared.notJson === 400 && R.shared.del === 200 && R.shared.gone === 404,
  validate: R.validate.badId === 400 && R.validate.noProj === 400 && R.validate.badFile === 400 && R.validate.unknown === 404 && R.validate.badShare === 400,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R }, null, 1));
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); console.error(log.join("").slice(-1500)); process.exit(1); }
console.log("cloud-api OK");
