/* ═══════════════════════════════════════════════════════════════
   ElectraCAD Studio — クラウド側 (Cloudflare Workers + D1 + R2)

   ・静的ファイル (アプリ本体) は ASSETS が配信する。/api/* と /share/* だけ
     この Worker が受ける (wrangler.jsonc の run_worker_first)
   ・利用者は Cloudflare Access が付ける Cf-Access-Authenticated-User-Email で分かる
     (Access を通らない要求は 401。ローカル開発は DEV_EMAIL 変数で代用)
   ・D1 (SQLite) = 案件・版・出図・進捗・共有リンクの表。R2 = 図面 JSON と出図物
   ・/share/<token> は Access を通さずに読める閲覧専用リンク (進捗・出図物)。
     Access 側で /share/* をバイパスする設定が要る (README 参照)
   ・表は起動時に CREATE TABLE IF NOT EXISTS で作る (マイグレーション運用なし)
   ═══════════════════════════════════════════════════════════════ */

const SELF = "electracad";
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, dwg_no TEXT DEFAULT '', rev TEXT DEFAULT '0',
     owner TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
     pages INTEGER DEFAULT 0, devices INTEGER DEFAULT 0, wires INTEGER DEFAULT 0, size INTEGER DEFAULT 0,
     deleted INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS versions (
     id TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL,
     note TEXT DEFAULT '', r2_key TEXT NOT NULL, size INTEGER DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS versions_project ON versions(project_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS releases (
     id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL,
     rev TEXT DEFAULT '0', seq INTEGER DEFAULT 1, note TEXT DEFAULT '', pages INTEGER DEFAULT 0,
     drc_err INTEGER DEFAULT 0, drc_warn INTEGER DEFAULT 0, files TEXT DEFAULT '[]')`,
  `CREATE INDEX IF NOT EXISTS releases_project ON releases(project_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS progress (
     project_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, json TEXT NOT NULL, md TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS shares (
     token TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL,
     expires_at TEXT, revoked INTEGER DEFAULT 0)`,
  // 共通セット (自作シンボル・パレットの棚)。中身は R2、いつ・誰が・どの版かは D1
  `CREATE TABLE IF NOT EXISTS shared (
     key TEXT PRIMARY KEY, ver TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, size INTEGER DEFAULT 0, r2_key TEXT NOT NULL)`,
];
/* あとから足した列 (ALTER は「既にある」と失敗するので 1 本ずつ流して失敗は無視する)
   releases.version … 出図したときの図面の版 (versions.id)。他のブラウザが「そのときの図面」を開くのに使う
   releases.extra   … 履歴の表示に要る細目 (設計者・機器数・配線数・図番・ページ名) の JSON */
const SCHEMA_ADD = [
  "ALTER TABLE releases ADD COLUMN version TEXT DEFAULT ''",
  "ALTER TABLE releases ADD COLUMN extra TEXT DEFAULT '{}'",
];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = env.DB.batch([...SCHEMA, ...JOB_SCHEMA].map(s => env.DB.prepare(s)))
    .then(() => Promise.all(SCHEMA_ADD.map(s => env.DB.prepare(s).run().catch(() => null))))   // 既にある列なら失敗するだけ
    .catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 出図の記録の行 → JSON (files と extra は文字列で持っている) */
const relRow = r => { let extra = {}; try { extra = JSON.parse(r.extra || "{}") || {}; } catch (e) { /* 壊れていれば空 */ } return { ...r, files: JSON.parse(r.files || "[]"), version: r.version || "", extra }; };
const NAME_RE = /^[^/\\\u0000-\u001f]{1,160}$/;
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
const err = (status, message) => json({ error: message }, status);
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID().replace(/-/g, "");
function userOf(req, env) {
  return req.headers.get("cf-access-authenticated-user-email") || env.DEV_EMAIL || "";
}
function safeName(s) {
  const n = String(s || "").trim();
  return NAME_RE.test(n) && n !== "." && n !== ".." ? n : null;
}
const mimeOf = name => {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  const ext = m ? m[1].toLowerCase() : "";
  return { pdf: "application/pdf", dxf: "application/dxf", json: "application/json", csv: "text/csv; charset=utf-8",
    zip: "application/zip", svg: "image/svg+xml", txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8" }[ext] || "application/octet-stream";
};
const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.startsWith("/api/")) {
        await ensureSchema(env);
        const email = userOf(req, env);
        if (!email) return err(401, "Cloudflare Access のサインインが必要です");
        return await api(req, env, url, email);
      }
      if (path.startsWith("/share/")) {
        await ensureSchema(env);
        return await share(req, env, url);
      }
    } catch (e) {
      return err(500, (e && e.message) || String(e));
    }
    return env.ASSETS.fetch(req);
  },
};

/* ── 共通セット /api/shared ──
   社内で 1 セットだけ持つもの (ElectraCAD: 自作シンボル・パレットの棚と分類) を置く場所。
   どのブラウザで開いても同じものが降りてきて、変えればみんなに届く。
   ・中身 (数 MB になりうる JSON) は R2 の shared/<key>.json、「いつ・誰が・どの版 (ver)」は D1
   ・GET は R2 の本文をそのまま返し、版などはヘッダー (x-shared-ver / -updated-at / -updated-by / -size)
   ・PUT は x-shared-base に「最後に見た ver」を入れる。サーバーの ver と違えば 409 (別の人が先に更新した) —
     クライアントは降ろして併合してから、もらった ver を base に入れて出し直す。'*' は強制上書き
   Panel Studio の worker.js と同じ形 (表名と R2 の接頭辞だけ違う) */
const SHARED_TABLE = "shared";
const SHARED_KEY_RE = /^[a-z][a-zA-Z0-9_-]{0,31}$/;
const SHARED_MAX = 32 * 1024 * 1024;
async function sharedApi(req, env, email, seg, at) {
  const m = req.method;
  if (seg.length === 2 && m === "GET") {
    const rs = await env.DB.prepare(`SELECT key,ver,updated_at,updated_by,size FROM ${SHARED_TABLE} ORDER BY key`).all();
    return json({ shared: rs.results || [] });
  }
  const key = seg[2];
  if (seg.length !== 3 || !SHARED_KEY_RE.test(key || "")) return err(400, "key");
  const r2 = `shared/${key}.json`;
  if (m === "GET") {
    const row = await env.DB.prepare(`SELECT * FROM ${SHARED_TABLE} WHERE key=?`).bind(key).first();
    if (!row) return err(404, "共通セットはまだありません");
    const obj = await env.FILES.get(r2);
    if (!obj) return err(404, "共通セットの中身がありません");
    return new Response(obj.body, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "x-shared-ver": row.ver, "x-shared-updated-at": row.updated_at, "x-shared-updated-by": row.updated_by, "x-shared-size": String(row.size) } });
  }
  if (m === "PUT") {
    const base = req.headers.get("x-shared-base") || "";
    const buf = await req.arrayBuffer();
    if (buf.byteLength > SHARED_MAX) return err(413, `大きすぎます (${Math.round(buf.byteLength / 1048576)} MB。上限 ${SHARED_MAX / 1048576} MB)`);
    const head = new TextDecoder().decode(buf.slice(0, 4)).replace(/^\uFEFF/, "").trim()[0];
    if (head !== "{" && head !== "[") return err(400, "JSON が必要です");
    const row = await env.DB.prepare(`SELECT ver,updated_at,updated_by FROM ${SHARED_TABLE} WHERE key=?`).bind(key).first();
    if (row && base !== "*" && base !== row.ver) {
      return json({ error: `競合: ${row.updated_by} が ${row.updated_at.slice(0, 16).replace("T", " ")} に先に更新しています`, ver: row.ver, updated_at: row.updated_at, updated_by: row.updated_by }, 409);
    }
    const ver = uid();
    await env.FILES.put(r2, buf, { httpMetadata: { contentType: "application/json" } });
    await env.DB.prepare(`INSERT INTO ${SHARED_TABLE} (key,ver,updated_at,updated_by,size,r2_key) VALUES (?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET ver=excluded.ver, updated_at=excluded.updated_at, updated_by=excluded.updated_by, size=excluded.size`)
      .bind(key, ver, at, email, buf.byteLength, r2).run();
    return json({ ok: true, key, ver, updated_at: at, updated_by: email, size: buf.byteLength });
  }
  if (m === "DELETE") {
    await env.DB.prepare(`DELETE FROM ${SHARED_TABLE} WHERE key=?`).bind(key).run();
    await env.FILES.delete(r2);
    return json({ ok: true });
  }
  return err(404, "not found");
}

/* ── /api ── */
async function api(req, env, url, email) {
  const seg = url.pathname.split("/").filter(Boolean);   // ["api", ...]
  const m = req.method;
  const at = new Date().toISOString();

  if (seg[1] === "me" && m === "GET") return json({ email, cloud: true, app: SELF, at });
  // 案件 (Panel Studio との紐づけ) と相手側の読み取り
  if (seg[1] === "jobs" || seg[1] === "peer") return jobApi(req, env, url, email, seg);
  // 共通セット (社内で 1 セット: 自作シンボル・パレットの棚)
  if (seg[1] === "shared") return sharedApi(req, env, email, seg, at);

  // 案件
  if (seg[1] === "projects" && seg.length === 2 && m === "GET") {
    const rs = await env.DB.prepare("SELECT id,name,dwg_no,rev,owner,created_at,updated_at,updated_by,pages,devices,wires,size FROM projects WHERE deleted=0 ORDER BY updated_at DESC LIMIT 500").all();
    return json({ projects: rs.results || [] });
  }
  if (seg[1] === "projects" && seg.length >= 3) {
    const id = seg[2];
    if (!ID_RE.test(id)) return err(400, "id");
    if (seg.length === 3 && m === "GET") {
      const meta = await env.DB.prepare("SELECT * FROM projects WHERE id=? AND deleted=0").bind(id).first();
      if (!meta) return err(404, "案件がありません");
      const obj = await env.FILES.get(`projects/${id}/current.json`);
      if (!obj) return err(404, "図面データがありません");
      return json({ meta, project: await obj.json() });
    }
    if (seg.length === 3 && m === "PUT") {
      const body = await req.json().catch(() => null);
      if (!body || !body.project || !Array.isArray(body.project.pages)) return err(400, "project が必要です");
      const p = body.project;
      const text = JSON.stringify(p);
      const name = String(p.name || "無題").slice(0, 160);
      const meta = (p.meta || {});
      const pages = p.pages.length;
      const devices = p.pages.reduce((a, pg) => a + ((pg.devices || []).length), 0);
      const wires = p.pages.reduce((a, pg) => a + ((pg.wires || []).length), 0);
      const vid = uid();
      const key = `projects/${id}/v/${at.replace(/[:.]/g, "")}-${vid}.json`;
      await env.FILES.put(`projects/${id}/current.json`, text, { httpMetadata: { contentType: "application/json" } });
      await env.FILES.put(key, text, { httpMetadata: { contentType: "application/json" } });
      const cur = await env.DB.prepare("SELECT id FROM projects WHERE id=?").bind(id).first();
      const stmts = [];
      if (cur) {
        stmts.push(env.DB.prepare("UPDATE projects SET name=?,dwg_no=?,rev=?,updated_at=?,updated_by=?,pages=?,devices=?,wires=?,size=?,deleted=0 WHERE id=?")
          .bind(name, meta.dwgNo || "", meta.rev || "0", at, email, pages, devices, wires, text.length, id));
      } else {
        stmts.push(env.DB.prepare("INSERT INTO projects (id,name,dwg_no,rev,owner,created_at,updated_at,updated_by,pages,devices,wires,size) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
          .bind(id, name, meta.dwgNo || "", meta.rev || "0", email, at, at, email, pages, devices, wires, text.length));
      }
      stmts.push(env.DB.prepare("INSERT INTO versions (id,project_id,created_at,created_by,note,r2_key,size) VALUES (?,?,?,?,?,?,?)")
        .bind(vid, id, at, email, String(body.note || "").slice(0, 200), key, text.length));
      if (body.progress && body.progress.json) {
        stmts.push(env.DB.prepare("INSERT INTO progress (project_id,updated_at,updated_by,json,md) VALUES (?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET updated_at=excluded.updated_at,updated_by=excluded.updated_by,json=excluded.json,md=excluded.md")
          .bind(id, at, email, JSON.stringify(body.progress.json), String(body.progress.md || "")));
      }
      if (Array.isArray(body.bom)) stmts.push(bomStmt(env, id, email, at, body.bom));   // 部品表 (案件の突き合わせに使う)
      await env.DB.batch(stmts);
      // 版は直近 50 まで (古い R2 も消す)
      const old = await env.DB.prepare("SELECT id,r2_key FROM versions WHERE project_id=? ORDER BY created_at DESC LIMIT -1 OFFSET 50").bind(id).all();
      for (const v of (old.results || [])) {
        await env.FILES.delete(v.r2_key);
        await env.DB.prepare("DELETE FROM versions WHERE id=?").bind(v.id).run();
      }
      return json({ ok: true, id, version: vid, updated_at: at, updated_by: email, pages, devices, wires, size: text.length });
    }
    if (seg.length === 3 && m === "DELETE") {
      await env.DB.prepare("UPDATE projects SET deleted=1, updated_at=?, updated_by=? WHERE id=?").bind(at, email, id).run();
      return json({ ok: true });
    }
    if (seg[3] === "versions" && m === "GET") {
      const rs = await env.DB.prepare("SELECT id,created_at,created_by,note,size FROM versions WHERE project_id=? ORDER BY created_at DESC").bind(id).all();
      return json({ versions: rs.results || [] });
    }
    if (seg[3] === "progress" && m === "GET") {
      const row = await env.DB.prepare("SELECT * FROM progress WHERE project_id=?").bind(id).first();
      if (!row) return err(404, "進捗がありません");
      return json({ updated_at: row.updated_at, updated_by: row.updated_by, progress: JSON.parse(row.json), md: row.md });
    }
    if (seg[3] === "bom" && m === "GET") {
      const row = await env.DB.prepare("SELECT * FROM boms WHERE project_id=?").bind(id).first();
      if (!row) return err(404, "部品表がありません");
      return json({ updated_at: row.updated_at, updated_by: row.updated_by, bom: JSON.parse(row.json) });
    }
    if (seg[3] === "progress" && m === "PUT") {
      const body = await req.json().catch(() => null);
      if (!body || !body.json) return err(400, "json が必要です");
      await env.DB.prepare("INSERT INTO progress (project_id,updated_at,updated_by,json,md) VALUES (?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET updated_at=excluded.updated_at,updated_by=excluded.updated_by,json=excluded.json,md=excluded.md")
        .bind(id, at, email, JSON.stringify(body.json), String(body.md || "")).run();
      return json({ ok: true, updated_at: at });
    }
    if (seg[3] === "releases" && m === "GET") {
      const rs = await env.DB.prepare("SELECT * FROM releases WHERE project_id=? ORDER BY created_at DESC").bind(id).all();
      return json({ releases: (rs.results || []).map(relRow) });
    }
    if (seg[3] === "releases" && m === "POST") {
      const body = await req.json().catch(() => null);
      if (!body) return err(400, "body");
      const rid = ID_RE.test(body.id || "") ? body.id : uid();
      const files = Array.isArray(body.files) ? body.files.map(safeName).filter(Boolean) : [];
      const version = ID_RE.test(body.version || "") ? body.version : "";
      const extra = body.extra && typeof body.extra === "object" ? JSON.stringify(body.extra).slice(0, 4000) : "{}";
      await env.DB.prepare("INSERT INTO releases (id,project_id,project_name,created_at,created_by,rev,seq,note,pages,drc_err,drc_warn,files,version,extra) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET files=excluded.files, note=excluded.note, version=excluded.version, extra=excluded.extra")
        .bind(rid, id, String(body.project || "").slice(0, 160), at, email, String(body.rev || "0"), +body.seq || 1, String(body.note || "").slice(0, 400),
          +body.pages || 0, +body.drcErr || 0, +body.drcWarn || 0, JSON.stringify(files), version, extra).run();
      return json({ ok: true, id: rid, created_at: at });
    }
  }
  if (seg[1] === "versions" && seg.length === 3 && m === "GET") {
    if (!ID_RE.test(seg[2])) return err(400, "id");
    const v = await env.DB.prepare("SELECT * FROM versions WHERE id=?").bind(seg[2]).first();
    if (!v) return err(404, "版がありません");
    const obj = await env.FILES.get(v.r2_key);
    if (!obj) return err(404, "図面データがありません");
    return json({ version: v, project: await obj.json() });
  }
  // 出図物
  if (seg[1] === "releases" && seg.length === 2 && m === "GET") {
    const rs = await env.DB.prepare("SELECT * FROM releases ORDER BY created_at DESC LIMIT 500").all();
    return json({ releases: (rs.results || []).map(relRow) });
  }
  if (seg[1] === "releases" && seg.length >= 3) {
    const rid = seg[2];
    if (!ID_RE.test(rid)) return err(400, "id");
    if (seg[3] === "files" && seg[4]) {
      const name = safeName(decodeURIComponent(seg.slice(4).join("/")));
      if (!name) return err(400, "ファイル名");
      const key = `releases/${rid}/${name}`;
      if (m === "PUT") {
        await env.FILES.put(key, req.body, { httpMetadata: { contentType: req.headers.get("content-type") || mimeOf(name) } });
        return json({ ok: true, name });
      }
      if (m === "GET") return fileResponse(await env.FILES.get(key), name);
    }
    if (seg.length === 3 && m === "GET") {
      const r = await env.DB.prepare("SELECT * FROM releases WHERE id=?").bind(rid).first();
      if (!r) return err(404, "出図の記録がありません");
      return json({ release: relRow(r) });
    }
  }
  // 共有リンク (Access を通さずに読める)
  if (seg[1] === "shares" && m === "POST") {
    const body = await req.json().catch(() => null);
    if (!body || !["progress", "release", "job"].includes(body.kind) || !ID_RE.test(body.ref || "")) return err(400, "kind / ref");
    const token = uid() + uid().slice(0, 16);
    const days = Math.min(3650, Math.max(1, +body.days || 365));
    let exp = new Date(Date.now() + days * 86400e3).toISOString();
    if (body.expires_at) {                                   // 期限を日時で指定 (ISO 8601)
      const t = Date.parse(body.expires_at);
      if (!Number.isFinite(t)) return err(400, "expires_at");
      exp = new Date(t).toISOString();
    }
    await env.DB.prepare("INSERT INTO shares (token,kind,ref_id,created_at,created_by,expires_at) VALUES (?,?,?,?,?,?)").bind(token, body.kind, body.ref, at, email, exp).run();
    return json({ ok: true, token, url: `${url.origin}/share/${token}`, expires_at: exp });
  }
  if (seg[1] === "shares" && seg.length === 2 && m === "GET") {
    const rs = await env.DB.prepare("SELECT token,kind,ref_id,created_at,created_by,expires_at,revoked FROM shares WHERE revoked=0 ORDER BY created_at DESC LIMIT 500").all();
    return json({ shares: rs.results || [] });
  }
  if (seg[1] === "shares" && seg.length === 3 && m === "DELETE") {
    await env.DB.prepare("UPDATE shares SET revoked=1 WHERE token=?").bind(seg[2]).run();
    return json({ ok: true });
  }
  return err(404, "not found");
}

function fileResponse(obj, name) {
  if (!obj) return err(404, "ファイルがありません");
  const h = new Headers();
  h.set("content-type", (obj.httpMetadata && obj.httpMetadata.contentType) || mimeOf(name));
  h.set("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
  h.set("cache-control", "private, max-age=60");
  return new Response(obj.body, { headers: h });
}

/* ── /share/<token>[/files/<name>] ── 閲覧専用。進捗は JSON (または Markdown)、出図物は一覧の HTML とファイル */
async function share(req, env, url) {
  const seg = url.pathname.split("/").filter(Boolean);   // ["share", token, ...]
  const token = seg[1] || "";
  if (!/^[a-f0-9]{48}$/.test(token)) return err(404, "not found");
  const s = await env.DB.prepare("SELECT * FROM shares WHERE token=? AND revoked=0").bind(token).first();
  if (!s) return err(404, "リンクが無効です");
  if (s.expires_at && s.expires_at < now()) return err(410, "リンクの期限が切れています");
  if (s.kind === "job") return jobShare(req, env, url, s);
  if (s.kind === "progress") {
    const row = await env.DB.prepare("SELECT * FROM progress WHERE project_id=?").bind(s.ref_id).first();
    if (!row) return err(404, "進捗がありません");
    const wantMd = url.searchParams.get("format") === "md" || /text\/markdown/.test(req.headers.get("accept") || "");
    if (wantMd) return new Response(row.md || "", { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" } });
    return json({ updated_at: row.updated_at, progress: JSON.parse(row.json), md: row.md });
  }
  if (s.kind === "release") {
    const r = await env.DB.prepare("SELECT * FROM releases WHERE id=?").bind(s.ref_id).first();
    if (!r) return err(404, "出図の記録がありません");
    const files = JSON.parse(r.files || "[]");
    if (seg[2] === "files" && seg[3]) {
      const name = safeName(decodeURIComponent(seg.slice(3).join("/")));
      if (!name || !files.includes(name)) return err(404, "ファイルがありません");
      return fileResponse(await env.FILES.get(`releases/${r.id}/${name}`), name);
    }
    if (url.searchParams.get("format") === "json") return json({ release: { ...r, files } });
    const rows = files.map(f => `<li><a href="/share/${token}/files/${encodeURIComponent(f)}">${esc(f)}</a></li>`).join("");
    const html = `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(r.project_name)} Rev ${esc(r.rev)} — 出図物</title>
<style>body{font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#1a1f2b}h1{font-size:20px}li{margin:6px 0}.dim{color:#667}</style>
<h1>${esc(r.project_name)} <span class="dim">Rev ${esc(r.rev)} / 第 ${esc(r.seq)} 版</span></h1>
<p class="dim">出図 ${esc(r.created_at.slice(0, 16).replace("T", " "))} UTC ・ ${esc(r.pages)} ページ ・ 検図 エラー ${esc(r.drc_err)} / 警告 ${esc(r.drc_warn)}${r.note ? " ・ " + esc(r.note) : ""}</p>
<ul>${rows || "<li class=dim>ファイルがありません</li>"}</ul>
<p class="dim">このリンクは閲覧専用です (ElectraCAD Studio)。</p></html>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  return err(404, "not found");
}

/* ══════════════ 案件 (Job): ElectraCAD × Panel Studio の紐づけ ══════════════
   2 つのアプリは同じ D1 / R2 を使う (ElectraCAD の表は素の名前、Panel Studio は ps_ 付き)。
   どちらの Worker からも相手側の表を読めるので、ここで
   ・相手アプリの案件一覧 / 部品表 / 出図物 の読み取り (/api/peer/…)
   ・案件 (jobs 表) = 電気図面の案件 id と盤配置の案件 id の対
   ・案件ビュー = 両方の進捗 + 回路図と盤配置の部品表の突き合わせ (Duet と購買が読む)
   を持つ。同じコードを両 Worker に置く (SELF だけ違う)。 */
const APPS = {
  "electracad":   { label: "電気設計 (ElectraCAD)",   projects: "projects",    progress: "progress",    boms: "boms",    releases: "releases",    r2: "",              sheets: null },
  "panel-studio": { label: "盤設計 (Panel Studio)",   projects: "ps_projects", progress: "ps_progress", boms: "ps_boms", releases: "ps_releases", r2: "panel-studio/", sheets: "ps_sheets" },
};
const PEER = SELF === "electracad" ? "panel-studio" : "electracad";
const ME = APPS[SELF], PR = APPS[PEER];
const JOB_SCHEMA = [
  // 自分と相手の表 (どちらの Worker が先に起きても両方ある)
  `CREATE TABLE IF NOT EXISTS projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, dwg_no TEXT DEFAULT '', rev TEXT DEFAULT '0',
     owner TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
     pages INTEGER DEFAULT 0, devices INTEGER DEFAULT 0, wires INTEGER DEFAULT 0, size INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS progress (
     project_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, json TEXT NOT NULL, md TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS releases (
     id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL,
     rev TEXT DEFAULT '0', seq INTEGER DEFAULT 1, note TEXT DEFAULT '', pages INTEGER DEFAULT 0,
     drc_err INTEGER DEFAULT 0, drc_warn INTEGER DEFAULT 0, files TEXT DEFAULT '[]')`,
  `CREATE TABLE IF NOT EXISTS boms (project_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ps_projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, model TEXT DEFAULT '', status TEXT DEFAULT 'draft',
     owner TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
     items INTEGER DEFAULT 0, cuts INTEGER DEFAULT 0, size INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS ps_progress (
     project_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, json TEXT NOT NULL, md TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS ps_releases (
     id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL,
     company TEXT DEFAULT '', job_no TEXT DEFAULT '', owner TEXT DEFAULT '', completed_at TEXT DEFAULT '', note TEXT DEFAULT '',
     items INTEGER DEFAULT 0, files TEXT DEFAULT '[]')`,
  `CREATE TABLE IF NOT EXISTS ps_boms (project_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ps_sheets (project_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS jobs (
     id TEXT PRIMARY KEY, name TEXT DEFAULT '', job_no TEXT DEFAULT '', ecad_id TEXT DEFAULT '', ps_id TEXT DEFAULT '',
     created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL)`,
];

/** 型式の突き合わせ用に正規化する (大小・全角・空白・記号の違いを吸収) */
function normModel(s) {
  return String(s || "").replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))   // 全角英数記号 → 半角
    .toUpperCase().replace(/[\s\u3000\-_/().,・]/g, "");
}
/** 回路図の部品表 (ElectraCAD) と盤配置の部品表 (Panel Studio) を型式で突き合わせる */
function mergeBom(ecad, ps) {
  const rows = new Map();
  const derived = [];
  let noModel = 0;
  for (const l of (ecad || [])) {
    const model = String(l.model || "").trim();
    if (!model || model === "—") { noModel += 1; continue; }
    const k = normModel(model);
    const r = rows.get(k) || { model, name: l.name || "", maker: "", qtyEcad: 0, qtyPanel: 0, tags: [], unit: "個", unitPrice: null, amount: null };
    r.qtyEcad += +l.qty || 0;
    if (Array.isArray(l.tags)) r.tags.push(...l.tags);
    rows.set(k, r);
  }
  for (const l of (ps || [])) {
    if (l.source === "derived") { derived.push({ model: l.model, name: l.name, maker: l.maker || "", qty: +l.qty || 0, unit: l.unit || "", unitPrice: l.unitPrice ?? null, amount: l.amount ?? null }); continue; }
    // 盤側は「MY2N-D2 + PYF08A」のように組み合わせで 1 行になることがある。
    // 回路図側に組み合わせの一部 (リレー本体) があればそこへ当てる
    const keys = [normModel(l.model), ...String(l.model || "").split("+").map(normModel)];
    const k = keys.find(x => x && rows.has(x)) || keys[0];
    const r = rows.get(k) || { model: l.model, name: l.name || "", maker: "", qtyEcad: 0, qtyPanel: 0, tags: [], unit: "個", unitPrice: null, amount: null };
    r.qtyPanel += +l.qty || 0;
    r.maker = r.maker || l.maker || "";
    r.name = r.name || l.name || "";
    r.unit = l.unit || r.unit;
    if (l.unitPrice != null) r.unitPrice = +l.unitPrice;
    rows.set(k, r);
  }
  const lines = [...rows.values()].map(r => {
    const qty = Math.max(r.qtyEcad, r.qtyPanel);
    const status = r.qtyEcad && !r.qtyPanel ? "盤に未配置" : !r.qtyEcad && r.qtyPanel ? "回路図に無い" : r.qtyEcad !== r.qtyPanel ? "数量不一致" : "一致";
    return { ...r, qty, amount: r.unitPrice != null ? r.unitPrice * qty : null, status };
  }).sort((a, b) => a.model.localeCompare(b.model, "ja"));
  const count = st => lines.filter(l => l.status === st).length;
  const hasPanel = (ps || []).length > 0;
  const summary = {
    lines: lines.length, matched: count("一致"), missingInPanel: count("盤に未配置"), missingInSchematic: count("回路図に無い"), qtyMismatch: count("数量不一致"),
    noPrice: hasPanel ? lines.filter(l => l.unitPrice == null).length : 0, noModel, derived: derived.length,
    total: [...lines, ...derived].reduce((a, l) => a + (l.amount || 0), 0), hasPanel, hasSchematic: (ecad || []).length > 0,
  };
  return { lines, derived, summary };
}
async function jobSide(env, app, id) {
  if (!id) return null;
  const t = APPS[app];
  const meta = await env.DB.prepare(`SELECT * FROM ${t.projects} WHERE id=?`).bind(id).first();
  const prog = await env.DB.prepare(`SELECT updated_at, json FROM ${t.progress} WHERE project_id=?`).bind(id).first();
  const bom = await env.DB.prepare(`SELECT updated_at, json FROM ${t.boms} WHERE project_id=?`).bind(id).first();
  const p = prog ? JSON.parse(prog.json) : null;
  return { app, label: t.label, id, name: meta ? meta.name : "", updated_at: meta ? meta.updated_at : null, updated_by: meta ? meta.updated_by : "",
    missing: !meta, percent: p ? +p.percent || 0 : null, done: p ? +p.done || 0 : 0, total: p ? +p.total || 0 : 0,
    steps: p ? (p.steps || []).map(s => ({ name: s.name, ok: !!s.ok, left: s.left, unit: s.unit, note: s.note })) : [],
    myTasks: p ? (p.myTasks || []) : [], progress_at: prog ? prog.updated_at : null,
    bom: bom ? JSON.parse(bom.json) : [], bom_at: bom ? bom.updated_at : null };
}
/** 案件ビュー: 両方の進捗と突き合わせた部品表、全体の完了率と「次にやること」 */
async function jobView(env, job) {
  const ecad = await jobSide(env, "electracad", job.ecad_id);
  const ps = await jobSide(env, "panel-studio", job.ps_id);
  const bom = mergeBom(ecad ? ecad.bom : [], ps ? ps.bom : []);
  const s = bom.summary;
  const bomOk = s.hasSchematic && s.hasPanel && s.missingInPanel === 0 && s.missingInSchematic === 0 && s.qtyMismatch === 0 && s.noPrice === 0;
  const myTasks = [];
  if (!ecad) myTasks.push("電気図面 (ElectraCAD) の案件を紐づける");
  else if (ecad.percent === null) myTasks.push("電気図面をクラウドに保存する (進捗がまだありません)");
  else myTasks.push(...ecad.myTasks.map(t => `[電気] ${t}`));
  if (!ps) myTasks.push("盤配置 (Panel Studio) の案件を紐づける");
  else if (ps.percent === null) myTasks.push("盤配置をクラウドに保存する (進捗がまだありません)");
  else myTasks.push(...ps.myTasks.map(t => `[盤] ${t}`));
  if (s.hasSchematic && !s.hasPanel) myTasks.push("[盤] Panel Studio で「回路図の部品を取り込む」をして機器を配置する");
  if (s.missingInPanel) myTasks.push(`[盤] 回路図にあって盤に未配置の機器 ${s.missingInPanel} 品目を配置する (Panel Studio の「回路図の部品を取り込む」)`);
  if (s.missingInSchematic) myTasks.push(`[電気] 盤にあって回路図に無い機器 ${s.missingInSchematic} 品目を確認する`);
  if (s.qtyMismatch) myTasks.push(`[両方] 数量が合わない ${s.qtyMismatch} 品目を確認する`);
  if (s.noPrice) myTasks.push(`[購買] 単価の無い ${s.noPrice} 品目を見積依頼する`);
  if (s.noModel) myTasks.push(`[電気] 型式の無い部品 ${s.noModel} 行に型式を入れる`);
  const done = (ecad ? ecad.done : 0) + (ps ? ps.done : 0) + (bomOk ? 1 : 0);
  const total = (ecad && ecad.total ? ecad.total : 7) + (ps && ps.total ? ps.total : 6) + 1;
  const strip = x => x && { app: x.app, label: x.label, id: x.id, name: x.name, missing: x.missing, updated_at: x.updated_at, updated_by: x.updated_by,
    percent: x.percent, done: x.done, total: x.total, steps: x.steps, myTasks: x.myTasks, progress_at: x.progress_at, bom_at: x.bom_at, bomLines: x.bom.length };
  return { kind: "job", id: job.id, name: job.name, job_no: job.job_no, updated_at: job.updated_at, at: now(),
    electracad: strip(ecad), panel: strip(ps), bom, bomOk, done, total, percent: Math.round(done / total * 100), myTasks };
}
function jobMarkdown(v) {
  const side = x => !x ? "未紐づけ" : x.missing ? "案件が見つかりません" : x.percent === null ? `${x.name} — 進捗なし (まだクラウドに保存していない)` :
    `${x.name} — ${x.done}/${x.total} ステップ完了 (${x.percent}%)` + (x.myTasks.length ? `\n  次: ${x.myTasks.slice(0, 3).join(" ／ ")}` : "");
  const s = v.bom.summary;
  const lines = [
    `*案件 進捗* — ${v.name}${v.job_no ? ` (${v.job_no})` : ""} 全体 ${v.percent}%`,
    `電気設計 (ElectraCAD): ${side(v.electracad)}`,
    `盤設計 (Panel Studio): ${side(v.panel)}`,
    `部品表 (回路図 × 盤配置): ${s.lines} 品目 ・ 一致 ${s.matched} ・ 盤に未配置 ${s.missingInPanel} ・ 回路図に無い ${s.missingInSchematic} ・ 数量不一致 ${s.qtyMismatch} ・ 単価なし ${s.noPrice} ・ 派生部品 ${s.derived} ・ 合計 ¥${Math.round(s.total).toLocaleString("ja-JP")}`,
  ];
  const list = st => v.bom.lines.filter(l => l.status === st).slice(0, 10).map(l => `${l.model}×${l.qty}`).join(", ");
  if (s.missingInPanel) lines.push(`  盤に未配置: ${list("盤に未配置")}`);
  if (s.missingInSchematic) lines.push(`  回路図に無い: ${list("回路図に無い")}`);
  if (s.qtyMismatch) lines.push(`  数量不一致: ${v.bom.lines.filter(l => l.status === "数量不一致").slice(0, 10).map(l => `${l.model} 回路図 ${l.qtyEcad} / 盤 ${l.qtyPanel}`).join(", ")}`);
  if (v.myTasks.length) lines.push("", "*次にやること*", ...v.myTasks.map(t => `• ${t}`));
  lines.push("", `_${v.at.slice(0, 16).replace("T", " ")} UTC_`);
  return lines.join("\n");
}
function jobCsv(v) {
  const e = s => `"${String(s == null ? "" : s).replace(/"/g, '""')}"`;
  const head = "\ufeff型式,品名,メーカー,数量,単位,単価,金額,回路図 数量,盤 数量,状態,デバイスタグ";
  const rows = v.bom.lines.map(l => [l.model, l.name, l.maker, l.qty, l.unit, l.unitPrice ?? "", l.amount ?? "", l.qtyEcad, l.qtyPanel, l.status, (l.tags || []).join(" ")].map(e).join(","));
  const der = v.bom.derived.map(l => [l.model, l.name, l.maker, l.qty, l.unit, l.unitPrice ?? "", l.amount ?? "", "", l.qty, "派生部品 (盤)", ""].map(e).join(","));
  return [head, ...rows, ...der].join("\n");
}
async function jobRow(env, id) {
  return env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
}
/** /api/peer/… と /api/jobs… (api() から呼ぶ。該当しなければ null) */
async function jobApi(req, env, url, email, seg) {
  const m = req.method;
  const at = now();
  if (seg[1] === "peer") {
    if (seg[2] === "projects" && seg.length === 3 && m === "GET") {
      const rs = await env.DB.prepare(`SELECT * FROM ${PR.projects} WHERE deleted=0 ORDER BY updated_at DESC LIMIT 500`).all();
      return json({ app: PEER, projects: rs.results || [] });
    }
    if (seg[2] === "projects" && seg.length === 5 && ID_RE.test(seg[3]) && m === "GET") {
      if (seg[4] === "bom") {
        const row = await env.DB.prepare(`SELECT updated_at, json FROM ${PR.boms} WHERE project_id=?`).bind(seg[3]).first();
        if (!row) return err(404, "相手側の部品表がありません (まだクラウドに保存していない)");
        return json({ app: PEER, updated_at: row.updated_at, bom: JSON.parse(row.json) });
      }
      if (seg[4] === "releases") {
        const rs = await env.DB.prepare(`SELECT * FROM ${PR.releases} WHERE project_id=? ORDER BY created_at DESC`).bind(seg[3]).all();
        return json({ app: PEER, releases: (rs.results || []).map(r => ({ ...r, files: JSON.parse(r.files || "[]") })) });
      }
      if (seg[4] === "progress") {
        const row = await env.DB.prepare(`SELECT updated_at, json FROM ${PR.progress} WHERE project_id=?`).bind(seg[3]).first();
        if (!row) return err(404, "相手側の進捗がありません");
        return json({ app: PEER, updated_at: row.updated_at, progress: JSON.parse(row.json) });
      }
      /* 盤図 (Panel Studio が「ElectraCAD に送る」で置いた軽量 JSON)。設計完了の出図物を探し回らずに 1 回で読める */
      if (seg[4] === "sheets") {
        if (!PR.sheets) return err(404, "相手側に盤図はありません");
        const row = await env.DB.prepare(`SELECT updated_at, updated_by, json FROM ${PR.sheets} WHERE project_id=?`).bind(seg[3]).first();
        if (!row) return err(404, "Panel Studio 側にまだ盤図がありません (Panel Studio で「ElectraCAD に送る」を押すと上がります)");
        return json({ app: PEER, updated_at: row.updated_at, updated_by: row.updated_by, sheets: JSON.parse(row.json) });
      }
    }
    if (seg[2] === "releases" && seg[4] === "files" && seg[5] && ID_RE.test(seg[3]) && m === "GET") {
      const r = await env.DB.prepare(`SELECT files FROM ${PR.releases} WHERE id=?`).bind(seg[3]).first();
      const name = safeName(decodeURIComponent(seg.slice(5).join("/")));
      if (!r || !name || !JSON.parse(r.files || "[]").includes(name)) return err(404, "ファイルがありません");
      return fileResponse(await env.FILES.get(`${PR.r2}releases/${seg[3]}/${name}`), name);
    }
    return err(404, "not found");
  }
  if (seg[1] === "jobs") {
    const selfCol = SELF === "electracad" ? "ecad_id" : "ps_id";
    if (seg.length === 2 && m === "GET") {
      const pid = url.searchParams.get("project");
      const rs = pid
        ? await env.DB.prepare(`SELECT * FROM jobs WHERE ${selfCol}=? ORDER BY updated_at DESC`).bind(pid).all()
        : await env.DB.prepare("SELECT * FROM jobs ORDER BY updated_at DESC LIMIT 500").all();
      const jobs = [];
      for (const j of (rs.results || [])) {
        const e = j.ecad_id ? await env.DB.prepare("SELECT name,updated_at FROM projects WHERE id=?").bind(j.ecad_id).first() : null;
        const p = j.ps_id ? await env.DB.prepare("SELECT name,updated_at FROM ps_projects WHERE id=?").bind(j.ps_id).first() : null;
        jobs.push({ ...j, ecad_name: e ? e.name : "", ps_name: p ? p.name : "" });
      }
      return json({ jobs });
    }
    if (seg.length === 2 && m === "POST") {
      const body = await req.json().catch(() => null);
      if (!body) return err(400, "body");
      const ecad = body.ecad_id ? String(body.ecad_id) : "", ps = body.ps_id ? String(body.ps_id) : "";
      if ((ecad && !ID_RE.test(ecad)) || (ps && !ID_RE.test(ps)) || (!ecad && !ps)) return err(400, "ecad_id / ps_id");
      // 自分側の案件に既に案件があれば、その紐づけを更新する (案件は 1 図面に 1 つ)
      const mine = SELF === "electracad" ? ecad : ps;
      const cur = mine ? await env.DB.prepare(`SELECT * FROM jobs WHERE ${selfCol}=?`).bind(mine).first() : null;
      const name = String(body.name || (cur && cur.name) || "").slice(0, 160);
      const jobNo = String(body.job_no || (cur && cur.job_no) || "").slice(0, 80);
      if (cur) {
        await env.DB.prepare("UPDATE jobs SET name=?, job_no=?, ecad_id=?, ps_id=?, updated_at=? WHERE id=?")
          .bind(name, jobNo, ecad || cur.ecad_id, ps || cur.ps_id, at, cur.id).run();
        return json({ ok: true, id: cur.id, updated: true });
      }
      const id = "job" + uid().slice(0, 20);
      await env.DB.prepare("INSERT INTO jobs (id,name,job_no,ecad_id,ps_id,created_at,created_by,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, name, jobNo, ecad, ps, at, email, at).run();
      return json({ ok: true, id, updated: false });
    }
    if (seg.length >= 3) {
      const id = seg[2];
      if (!ID_RE.test(id)) return err(400, "id");
      const job = await jobRow(env, id);
      if (!job) return err(404, "案件がありません");
      if (seg.length === 3 && m === "GET") return json(await jobView(env, job));
      if (seg.length === 3 && m === "PUT") {
        const body = await req.json().catch(() => null);
        if (!body) return err(400, "body");
        const pick = (k, cur, re) => body[k] === undefined ? cur : (re && body[k] && !re.test(String(body[k])) ? null : String(body[k]));
        const name = pick("name", job.name), jobNo = pick("job_no", job.job_no), ecad = pick("ecad_id", job.ecad_id, ID_RE), ps = pick("ps_id", job.ps_id, ID_RE);
        if (ecad === null || ps === null) return err(400, "ecad_id / ps_id");
        await env.DB.prepare("UPDATE jobs SET name=?, job_no=?, ecad_id=?, ps_id=?, updated_at=? WHERE id=?").bind(name.slice(0, 160), jobNo.slice(0, 80), ecad, ps, at, id).run();
        return json({ ok: true, id });
      }
      if (seg.length === 3 && m === "DELETE") {
        await env.DB.prepare("DELETE FROM jobs WHERE id=?").bind(id).run();
        return json({ ok: true });
      }
      if (seg[3] === "bom" && m === "GET") {
        const v = await jobView(env, job);
        if (url.searchParams.get("format") === "csv") return new Response(jobCsv(v), { headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" } });
        return json({ id: job.id, name: job.name, bom: v.bom });
      }
    }
    return err(404, "not found");
  }
  return null;
}
/** 自分側の部品表 (PUT /api/projects/<id> の body.bom) を保存する文 */
function bomStmt(env, id, email, at, bom) {
  return env.DB.prepare(`INSERT INTO ${ME.boms} (project_id,updated_at,updated_by,json) VALUES (?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET updated_at=excluded.updated_at,updated_by=excluded.updated_by,json=excluded.json`)
    .bind(id, at, email, JSON.stringify(bom));
}
/** /share の kind=job (閲覧専用): JSON / ?format=md / ?format=csv (部品表) */
async function jobShare(req, env, url, s) {
  const job = await jobRow(env, s.ref_id);
  if (!job) return err(404, "案件がありません");
  const v = await jobView(env, job);
  const f = url.searchParams.get("format");
  if (f === "csv") return new Response(jobCsv(v), { headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" } });
  if (f === "md" || /text\/markdown/.test(req.headers.get("accept") || "")) return new Response(jobMarkdown(v), { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" } });
  return json({ ...v, md: jobMarkdown(v) });
}
