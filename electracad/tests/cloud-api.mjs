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
   ・validate : 不正な id / ファイル名 (.. や /) は 400、知らない経路は 404 */
import { spawn } from "child_process";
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
  R.release = { up1: up1.s, up2: up2.s, rel: rel.s, n: rl.length, files: rl[0] && rl[0].files.join("|"), bytes: fb.length === pdf.length && fb[0] === 0x25 && fb[11] === 3,
    type: f.headers.get("content-type"), all: (await J("/api/releases")).b.releases.length >= 1, one: (await J("/api/releases/rel1")).b.release.rev };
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
    R.release.bytes && /pdf/.test(R.release.type) && R.release.all && R.release.one === "2",
  share: R.share.url && R.share.tokenLen === 48 && R.share.pj && R.share.md && R.share.mdAccept && R.share.html && R.share.file && R.share.rbad === 404 &&
    R.share.rhidden === 404 && R.share.expired === 410 && R.share.badExp === 400 && R.share.bad === 404 && R.share.listed && R.share.revoked === 404,
  validate: R.validate.badId === 400 && R.validate.noProj === 400 && R.validate.badFile === 400 && R.validate.unknown === 404 && R.validate.badShare === 400,
};
const bad = Object.entries(checks).filter(([, v]) => !v);
console.log(JSON.stringify({ checks, R }, null, 1));
if (bad.length) { console.error("FAIL:", bad.map(([k]) => k).join(", ")); console.error(log.join("").slice(-1500)); process.exit(1); }
console.log("cloud-api OK");
