/* ═══════════════════════════════════════════════════════════════
   ElectraCAD Studio — クラウド保存 (Cloudflare Workers + D1 + R2)

   アプリが https (Workers) から配信されているとき、/api/me が応えればクラウドが
   使える。図面は案件 id (App.project.cloudId) で保存し、どの PC から開いても
   同じものになる。上書き保存 (Ctrl+S) は、クラウドから開いた/保存した図面なら
   クラウドへ書く。設計完了の出図物 (PDF/DXF/JSON) も R2 へ置き、閲覧専用リンク
   (Access を通さない /share/…) を発行できる — Duet や購買・製作がそこを読む。
   ═══════════════════════════════════════════════════════════════ */
const Cloud = { ok: false, email: "", checked: false, base: "" };

/** クラウドが使えるか調べる (起動時に 1 回。file:// では調べない) */
async function cloudDetect(force) {
  if (Cloud.checked && !force) return Cloud.ok;
  Cloud.checked = true;
  if (!force && !/^https?:$/.test(location.protocol)) { Cloud.ok = false; return false; }
  try {
    const r = await fetch(`${Cloud.base}/api/me`, { headers: { accept: "application/json" }, cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    Cloud.ok = !!j.cloud; Cloud.email = j.email || "";
  } catch (e) { Cloud.ok = false; Cloud.email = ""; }
  if (typeof UI !== "undefined" && UI.updateCloudBadge) UI.updateCloudBadge();
  return Cloud.ok;
}
async function cloudFetch(path, opt = {}) {
  const r = await fetch(`${Cloud.base}${path}`, { cache: "no-store", ...opt });
  if (!r.ok) {
    let msg = `${r.status}`;
    try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (e) { /* 本文なし */ }
    throw new Error(msg);
  }
  return r;
}
const cloudJSON = (path, opt) => cloudFetch(path, opt).then(r => r.json());
function cloudNewId() {
  return "pj" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
/** 進捗レポート (あれば) — クラウド保存と一緒に送る。Duet はこれを共有リンクで読む */
function cloudProgressPayload() {
  if (typeof buildProgressReport !== "function") return null;
  try { const r = buildProgressReport(); return { json: r, md: progressMarkdown(r) }; } catch (e) { return null; }
}

/** 今の図面をクラウドへ保存する (初回は案件 id を振る)。戻り値: 保存結果 or null */
async function cloudSave(opts = {}) {
  if (!Cloud.ok) { UI.setMsg("クラウドが使えません (https で開いてサインインしてください)"); return null; }
  if (!App.project.cloudId || opts.asNew) App.project.cloudId = cloudNewId();
  if (typeof syncProjectSymbols === "function") syncProjectSymbols();
  const id = App.project.cloudId;
  const body = JSON.stringify({ project: App.project, progress: cloudProgressPayload(), note: opts.note || "" });
  const res = await cloudJSON(`/api/projects/${encodeURIComponent(id)}`, { method: "PUT", headers: { "content-type": "application/json" }, body });
  App.dirty = false;
  if (UI.updateSaveButton) UI.updateSaveButton();
  if (typeof saveLocal === "function") saveLocal();
  UI.setMsg(`クラウドに保存しました — ${App.project.name} (${(res.size / 1024).toFixed(0)} KB, ${res.updated_by})`);
  return res;
}
/** クラウドの案件を開く (今の図面は作業中へ退避) */
async function cloudOpenProject(id) {
  const data = await cloudJSON(`/api/projects/${encodeURIComponent(id)}`);
  if (typeof wipStashCurrent === "function") await wipStashCurrent();
  commit();
  App.project = data.project;
  App.project.cloudId = id;
  if (typeof mergeProjectSymbols === "function") mergeProjectSymbols();
  if (typeof migrateFrameStyle === "function") migrateFrameStyle();
  App.pageIdx = 0;
  App.selection.clear();
  UI.renumberPages();
  applySheet();
  const nm = document.getElementById("projectName"); if (nm) nm.value = App.project.name;
  if (typeof normalizeWireNumbers === "function") normalizeWireNumbers();
  App.dirty = false;
  if (UI.updateSaveButton) UI.updateSaveButton();
  UI.refresh();
  if (typeof zoomFit === "function") zoomFit();
  UI.setMsg(`クラウドから開きました — ${App.project.name} (最終更新 ${(data.meta.updated_at || "").slice(0, 16).replace("T", " ")} ${data.meta.updated_by})`);
  return data.meta;
}
/** 設計完了の出図物を R2 へ置き、出図の記録を残す。失敗しても出図そのものは成立させる */
async function cloudOnRelease(out, entry) {
  if (!Cloud.ok) return null;
  if (!App.project.cloudId) App.project.cloudId = cloudNewId();
  const pid = App.project.cloudId;
  const rid = entry.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || cloudNewId();
  const names = [];
  for (const f of out) {
    const name = String(f.name).replace(/[\\/]/g, "_").slice(0, 160);
    const body = f.data instanceof Blob || f.data instanceof Uint8Array || typeof f.data === "string" ? f.data : String(f.data);
    await cloudFetch(`/api/releases/${encodeURIComponent(rid)}/files/${encodeURIComponent(name)}`, { method: "PUT", body });
    names.push(name);
  }
  await cloudJSON(`/api/projects/${encodeURIComponent(pid)}/releases`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: rid, project: App.project.name, rev: entry.rev, seq: entry.seq, note: entry.note, pages: entry.pages,
      drcErr: entry.drcErr, drcWarn: entry.drcWarn, files: names }) });
  // 図面そのものと進捗も、出図した姿で保存しておく
  await cloudSave({ note: `設計完了 Rev ${entry.rev} 第 ${entry.seq} 版` });
  return { id: rid, files: names };
}
/** 閲覧専用リンクを発行する (kind: "progress" = 進捗 / "release" = 出図物) */
async function cloudShare(kind, ref, days = 365) {
  return cloudJSON(`/api/shares`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind, ref, days }) });
}

/* ── UI ── */
UI.updateCloudBadge = () => {
  const el = document.getElementById("cloudBadge");
  if (!el) return;
  el.style.display = Cloud.ok ? "" : "none";
  el.title = Cloud.ok ? `クラウド保存が使えます (${Cloud.email})` : "";
};
UI.cloudSave = async (opts) => {
  try { await cloudSave(opts); } catch (e) { alert("クラウドへの保存に失敗しました: " + e.message); }
};
UI.cloudOpen = async () => {
  if (!Cloud.ok) { UI.setMsg("クラウドが使えません (https で開いてサインインしてください)"); return; }
  let list = [];
  try { list = (await cloudJSON("/api/projects")).projects || []; } catch (e) { alert("一覧を取れませんでした: " + e.message); return; }
  const fmt = t => (t || "").slice(0, 16).replace("T", " ");
  const body = h(`<div>
    <div class="prop-note" style="margin-top:0">クラウド (社内) に保存した図面です。開くと今の図面は「作業中」へ退避します。サインイン: <b>${escXML(Cloud.email)}</b></div>
    <div class="rel-head" style="grid-template-columns:1fr 120px 150px 160px 150px"><span>案件</span><span>図番 / 版</span><span>規模</span><span>最終更新</span><span>操作</span></div>
    <div class="rel-rows" id="cpRows">${list.length ? list.map(r => `
      <div class="rel-row" style="grid-template-columns:1fr 120px 150px 160px 150px" data-id="${r.id}">
        <span><b>${escXML(r.name)}</b>${r.id === App.project.cloudId ? ' <span class="rel-ok">(開いている図面)</span>' : ""}</span>
        <span class="mono">${escXML(r.dwg_no || "—")}<br><span class="rel-dim">Rev ${escXML(r.rev)}</span></span>
        <span class="rel-dim">${r.pages} ページ<br>機器 ${r.devices} / 配線 ${r.wires}</span>
        <span class="rel-dim mono" style="font-size:11px">${fmt(r.updated_at)}<br>${escXML(r.updated_by)}</span>
        <span class="rel-act"><button class="btn-solid cp-open" data-id="${r.id}">開く</button><button class="btn-solid cp-del" data-id="${r.id}">削除</button></span>
      </div>`).join("") : '<div class="se-empty" style="padding:24px">まだクラウドに保存した図面はありません — 「ファイル › クラウドに保存」で保存できます</div>'}</div>
  </div>`);
  const foot = h(`<div style="display:flex;gap:10px;width:100%"><span style="flex:1"></span><button class="btn-solid" id="cpClose">閉じる</button></div>`);
  const m = UI.openModal({ title: "クラウドの図面", sub: "社内のクラウド (Cloudflare D1 / R2) に保存した案件", body, foot, wide: true });
  foot.querySelector("#cpClose").addEventListener("click", m.close);
  body.querySelectorAll(".cp-open").forEach(b => b.addEventListener("click", async () => {
    try { await cloudOpenProject(b.dataset.id); m.close(); } catch (e) { alert("開けませんでした: " + e.message); }
  }));
  body.querySelectorAll(".cp-del").forEach(b => b.addEventListener("click", async () => {
    const r = list.find(x => x.id === b.dataset.id);
    if (!confirm(`クラウドの「${r.name}」を削除しますか？ (一覧から消えます。版の記録は残ります)`)) return;
    try { await cloudJSON(`/api/projects/${encodeURIComponent(r.id)}`, { method: "DELETE" }); m.close(); UI.cloudOpen(); }
    catch (e) { alert("削除できませんでした: " + e.message); }
  }));
};
