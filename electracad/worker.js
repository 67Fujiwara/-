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
];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = env.DB.batch(SCHEMA.map(s => env.DB.prepare(s))).catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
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

/* ── /api ── */
async function api(req, env, url, email) {
  const seg = url.pathname.split("/").filter(Boolean);   // ["api", ...]
  const m = req.method;
  const at = new Date().toISOString();

  if (seg[1] === "me" && m === "GET") return json({ email, cloud: true, at });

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
    if (seg[3] === "progress" && m === "PUT") {
      const body = await req.json().catch(() => null);
      if (!body || !body.json) return err(400, "json が必要です");
      await env.DB.prepare("INSERT INTO progress (project_id,updated_at,updated_by,json,md) VALUES (?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET updated_at=excluded.updated_at,updated_by=excluded.updated_by,json=excluded.json,md=excluded.md")
        .bind(id, at, email, JSON.stringify(body.json), String(body.md || "")).run();
      return json({ ok: true, updated_at: at });
    }
    if (seg[3] === "releases" && m === "GET") {
      const rs = await env.DB.prepare("SELECT * FROM releases WHERE project_id=? ORDER BY created_at DESC").bind(id).all();
      return json({ releases: (rs.results || []).map(r => ({ ...r, files: JSON.parse(r.files || "[]") })) });
    }
    if (seg[3] === "releases" && m === "POST") {
      const body = await req.json().catch(() => null);
      if (!body) return err(400, "body");
      const rid = ID_RE.test(body.id || "") ? body.id : uid();
      const files = Array.isArray(body.files) ? body.files.map(safeName).filter(Boolean) : [];
      await env.DB.prepare("INSERT INTO releases (id,project_id,project_name,created_at,created_by,rev,seq,note,pages,drc_err,drc_warn,files) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET files=excluded.files, note=excluded.note")
        .bind(rid, id, String(body.project || "").slice(0, 160), at, email, String(body.rev || "0"), +body.seq || 1, String(body.note || "").slice(0, 400),
          +body.pages || 0, +body.drcErr || 0, +body.drcWarn || 0, JSON.stringify(files)).run();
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
    return json({ releases: (rs.results || []).map(r => ({ ...r, files: JSON.parse(r.files || "[]") })) });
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
      return json({ release: { ...r, files: JSON.parse(r.files || "[]") } });
    }
  }
  // 共有リンク (Access を通さずに読める)
  if (seg[1] === "shares" && m === "POST") {
    const body = await req.json().catch(() => null);
    if (!body || !["progress", "release"].includes(body.kind) || !ID_RE.test(body.ref || "")) return err(400, "kind / ref");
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
