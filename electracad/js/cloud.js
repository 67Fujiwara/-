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
  if (Cloud.ok && typeof sharedStart === "function") sharedStart();   // 共通セット (自作シンボル・棚) を合わせる (待たない)
  if (Cloud.ok) cloudPullReleases().catch(() => { /* 降ろせなくても使える。次の起動でまた */ });   // 設計完了履歴 (待たない)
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

/** 部品表 (回路図の機器) — クラウド保存と一緒に送る。案件 (Panel Studio との突き合わせ) と購買が読む。
    型式は "—" を空にし、数量はデバイスタグの数 */
function cloudBomPayload() {
  if (typeof buildBOM !== "function") return null;
  try {
    return buildBOM().map(r => ({ name: r.name, model: r.typeRef && r.typeRef !== "—" ? String(r.typeRef) : "", qty: r.tags.length, tags: r.tags.slice(0, 50),
      cable: !!r.cable, len: r.cable ? +(r.len || 0).toFixed(1) : undefined }));
  } catch (e) { return null; }
}

/** 今の図面をクラウドへ保存する (初回は案件 id を振る)。戻り値: 保存結果 or null */
async function cloudSave(opts = {}) {
  if (!Cloud.ok) { UI.setMsg("クラウドが使えません (https で開いてサインインしてください)"); return null; }
  if (!App.project.cloudId || opts.asNew) App.project.cloudId = cloudNewId();
  if (typeof syncProjectSymbols === "function") syncProjectSymbols();
  const id = App.project.cloudId;
  const body = JSON.stringify({ project: App.project, progress: cloudProgressPayload(), bom: cloudBomPayload(), note: opts.note || "" });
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
  // 図面そのものと進捗を、出図した姿で先に保存する (その版 id を記録に添える → 他のブラウザが「そのときの図面」を開ける)
  const saved = await cloudSave({ note: `設計完了 Rev ${entry.rev} 第 ${entry.seq} 版` });
  await cloudJSON(`/api/projects/${encodeURIComponent(pid)}/releases`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: rid, project: App.project.name, rev: entry.rev, seq: entry.seq, note: entry.note, pages: entry.pages,
      drcErr: entry.drcErr, drcWarn: entry.drcWarn, files: names, version: (saved && saved.version) || "", extra: cloudRelExtra(entry) }) });
  return { id: rid, files: names, version: (saved && saved.version) || "" };
}
/** 出図の記録に添える細目 (履歴の一覧に出すもの。図面本体を開かずに表示できるように) */
const cloudRelExtra = e => ({ by: e.by || "", devices: +e.devices || 0, wires: +e.wires || 0, dwgNos: (e.dwgNos || []).slice(0, 200), pageNames: (e.pageNames || []).slice(0, 200) });
/** 閲覧専用リンクを発行する (kind: "progress" = 進捗 / "release" = 出図物) */
async function cloudShare(kind, ref, days = 365) {
  return cloudJSON(`/api/shares`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind, ref, days }) });
}

/* ── 案件 (Panel Studio との紐づけ) ── 両アプリは同じクラウドなので、相手の案件一覧・部品表・出図物を読める */
const cloudPeerProjects = () => cloudJSON("/api/peer/projects").then(j => j.projects || []);
/** この図面の案件 (無ければ null) */
async function cloudJobOfProject() {
  if (!App.project.cloudId) return null;
  const jobs = (await cloudJSON(`/api/jobs?project=${encodeURIComponent(App.project.cloudId)}`)).jobs || [];
  return jobs[0] || null;
}
/** Panel Studio の案件と紐づける (未保存ならまず保存して案件 id を付ける) */
async function cloudJobLink(psId, name) {
  if (!App.project.cloudId) await cloudSave();
  return cloudJSON("/api/jobs", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ecad_id: App.project.cloudId, ps_id: psId, name: name || App.project.name, job_no: projectMeta().dwgNo || "" }) });
}
const cloudJobView = id => cloudJSON(`/api/jobs/${encodeURIComponent(id)}`);
/** Panel Studio の盤図を取って図面に差し込む。
    まず「ElectraCAD に送る」で置かれた軽量 JSON (1 リクエスト・2 枚) を読み、
    無ければ最新の設計完了の出図物から `*_electracad.json` (4 枚) を探す */
async function cloudPullPanelSheets(psId) {
  let data = null, from = "";
  try {
    const r = await cloudJSON(`/api/peer/projects/${encodeURIComponent(psId)}/sheets`);
    data = r.sheets; from = `Panel Studio から送られた盤図 ${r.updated_at ? new Date(r.updated_at).toLocaleString() : ""}`.trim();
  } catch (e) {
    if (!/^404/.test(e.message) && !/まだ盤図がありません|盤図はありません/.test(e.message)) throw e;
  }
  if (!data) {
    const rels = (await cloudJSON(`/api/peer/projects/${encodeURIComponent(psId)}/releases`)).releases || [];
    const hit = rels.map(r => ({ r, f: (r.files || []).find(f => /_electracad\.json$/i.test(f)) })).find(x => x.f);
    if (!hit) throw new Error("Panel Studio 側にまだ盤図がありません (Panel Studio で「ElectraCAD に送る」を押すか、「設計完了」すると盤図が上がります)");
    data = await cloudJSON(`/api/peer/releases/${encodeURIComponent(hit.r.id)}/files/${encodeURIComponent(hit.f)}`);
    from = `設計完了の出図物 ${hit.f}`;
  }
  commit();
  const res = panelInsertPages(data);
  UI.renumberPages();
  const first = App.project.pages.findIndex(p2 => p2.kind === "panel");
  if (first >= 0) { App.pageIdx = first; applySheet(curPage()); }
  UI.refresh(true);
  saveLocal();
  return { ...res, file: from };
}
/** 案件の閲覧専用リンクを Duet に読ませる指示文 (電気・盤・部品表をまとめて) */
function cloudJobDuetPrompt(url) {
  const link = url || "<案件の閲覧専用リンク>";
  return `あなたは制御盤の設計 (電気図面 = ElectraCAD、盤配置 = Panel Studio) と購買を進めるアシスタントです。
毎朝 8:30 に ${link}?format=md を読んでください (サインイン不要。案件の電気設計・盤設計それぞれの進捗と、回路図と盤配置を突き合わせた部品表が入っています。JSON は ?format=md を外す、部品表の CSV は ?format=csv)。

やってほしいこと:
1. 電気設計・盤設計それぞれの完了率と「次にやること」を 3 行以内でまとめる。
2. 部品表で「盤に未配置」があれば盤設計の担当に、「回路図に無い」「数量不一致」があれば電気設計の担当に確認を出す。「単価なし」は購買に見積依頼のタスクを起こす。
3. 電気設計と盤設計の両方が設計完了になったら、部品表 (CSV) から発注リストを作り、購買 (発注)・板金 (加工穴 DXF)・組立 (機器つき PDF と電気図面) のタスクを起こして担当を割り当てる。
4. 全体の % が 3 日変わらない案件は、止まっている理由を本人に聞いて催促する。
設計内容・数量・単価を勝手に変えないこと。判断に迷うことは質問として返すこと。`;
}

/* ── UI ── */
UI.updateCloudBadge = () => {
  const el = document.getElementById("cloudBadge");
  if (!el) return;
  el.style.display = Cloud.ok ? "" : "none";
  el.title = Cloud.ok ? `クラウド保存が使えます (${Cloud.email})${typeof sharedStatusText === "function" && sharedStatusText() ? `\n共通セット (自作シンボル・棚): ${sharedStatusText()}` : ""}` : "";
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
    <div class="prop-note" id="cpShared" title="社内で 1 セットの自作シンボル・パレットの棚・記号の分類をクラウドと合わせます。どのブラウザで開いても同じものが降りてきて、変えればみんなに届きます (変更が止まって 20 秒で上げる)。クリックでいま合わせる" style="cursor:pointer">共通セット (自作シンボル・棚): <span id="cpSharedText">${escXML(sharedStatusText())}</span></div>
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
  const pend = cloudSaveAllPending();
  const foot = h(`<div style="display:flex;gap:10px;width:100%;align-items:center">
    <button class="btn-solid" id="cpSaveAll" ${pend.total ? "" : "disabled"} title="ブラウザの中の作業中の図面・設計完了履歴のうち、まだクラウドに無いものを全部クラウドに置く。引っ越しで持ってきた過去の図面を、ブラウザが消えても残る場所へ">まとめてクラウドに保存 (未保存 ${pend.total} 件)</button>
    <span class="rel-dim" id="cpSaveAllNote" style="flex:1;font-size:11.5px"></span><button class="btn-solid" id="cpClose">閉じる</button></div>`);
  const m = UI.openModal({ title: "クラウドの図面", sub: "社内のクラウド (Cloudflare D1 / R2) に保存した案件", body, foot, wide: true });
  foot.querySelector("#cpClose").addEventListener("click", m.close);
  body.querySelector("#cpShared").addEventListener("click", async () => {
    await sharedSyncAll();
    const t = body.querySelector("#cpSharedText"); if (t) t.textContent = sharedStatusText();
  });
  foot.querySelector("#cpSaveAll").addEventListener("click", async () => {
    const btn = foot.querySelector("#cpSaveAll"); btn.disabled = true; btn.textContent = "置いています…";
    const r = await UI.cloudSaveAll();
    if (!r) { const p2 = cloudSaveAllPending(); btn.disabled = !p2.total; btn.textContent = `まとめてクラウドに保存 (未保存 ${p2.total} 件)`; return; }
    foot.querySelector("#cpSaveAllNote").textContent = cloudSaveAllText(r);
    const p2 = cloudSaveAllPending(); btn.textContent = `まとめてクラウドに保存 (未保存 ${p2.total} 件)`; btn.disabled = !p2.total;
    try { list = (await cloudJSON("/api/projects")).projects || []; } catch (e) { /* 一覧の更新だけ失敗 */ }
    const rows = body.querySelector("#cpRows");
    if (rows) rows.innerHTML = list.map(r2 => `<div class="rel-row" style="grid-template-columns:1fr 120px 150px 160px 150px"><span><b>${escXML(r2.name)}</b></span><span class="mono">${escXML(r2.dwg_no || "—")}</span><span class="rel-dim">${r2.pages} ページ</span><span class="rel-dim mono" style="font-size:11px">${fmt(r2.updated_at)}</span><span class="rel-dim">開き直すと操作できます</span></div>`).join("");
  });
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

/** 案件ダイアログ: Panel Studio の案件と紐づけ、両方の進捗と部品表の突き合わせを見る。
    盤図の取り込み・案件の閲覧専用リンク (Duet 用) もここ */
UI.openJob = async () => {
  if (!Cloud.ok) { UI.setMsg("クラウドが使えません (https で開いてサインインしてください)"); return; }
  const fmt = t => (t || "").slice(0, 16).replace("T", " ");
  const yen = n => "¥" + Math.round(n || 0).toLocaleString("ja-JP");
  let job = null, view = null, peers = [];
  try {
    job = await cloudJobOfProject();
    if (job) view = await cloudJobView(job.id); else peers = await cloudPeerProjects();
  } catch (e) { alert("案件の情報を取れませんでした: " + e.message); return; }
  const JOB_SHARE_KEY = "ecad.jobShares";
  const shares = (() => { try { return JSON.parse(localStorage.getItem(JOB_SHARE_KEY) || "{}") || {}; } catch (e) { return {}; } })();
  const sideRow = (x, label) => !x
    ? `<div class="rel-row" style="grid-template-columns:170px 1fr"><span><b>${label}</b></span><span class="rel-dim">未紐づけ</span></div>`
    : `<div class="rel-row" style="grid-template-columns:170px 1fr"><span><b>${label}</b></span>
       <span>${escXML(x.name || "(案件が見つかりません)")} — ${x.percent === null ? '<span class="rel-dim">進捗なし (まだクラウドに保存していない)</span>' : `<b>${x.done}/${x.total} ステップ (${x.percent}%)</b>`}
       <span class="rel-dim mono" style="font-size:11px"> 更新 ${fmt(x.updated_at)}</span>
       ${x.myTasks && x.myTasks.length ? `<br><span class="rel-dim" style="font-size:11.5px">次: ${escXML(x.myTasks.slice(0, 3).join(" ／ "))}</span>` : ""}</span></div>`;
  const stCls = st => st === "一致" ? "rel-ok" : st === "派生部品 (盤)" ? "rel-dim" : "rel-bad";
  const bomRows = view ? [...view.bom.lines.map(l => ({ ...l, st: l.status })), ...view.bom.derived.map(l => ({ ...l, qtyEcad: "", qtyPanel: l.qty, st: "派生部品 (盤)" }))] : [];
  const body = h(`<div>
    ${job ? `
    <div class="prop-note" style="margin-top:0">案件 <b>${escXML(view.name || App.project.name)}</b>${view.job_no ? ` (${escXML(view.job_no)})` : ""} — 全体 <b>${view.percent}%</b>。
      電気図面 (この図面) と盤配置 (Panel Studio) を同じ案件として、進捗と部品表をまとめて見ます。</div>
    <div class="rel-rows" id="jbSides">${sideRow(view.electracad, "電気設計 (ElectraCAD)")}${sideRow(view.panel, "盤設計 (Panel Studio)")}</div>
    <div class="prop-sect">部品表の突き合わせ (回路図 × 盤配置)</div>
    <div class="prop-note" style="margin-top:0" id="jbSummary">${view.bom.summary.lines} 品目 ・ 一致 ${view.bom.summary.matched} ・ <span class="${view.bom.summary.missingInPanel ? "rel-bad" : ""}">盤に未配置 ${view.bom.summary.missingInPanel}</span> ・
      <span class="${view.bom.summary.missingInSchematic ? "rel-bad" : ""}">回路図に無い ${view.bom.summary.missingInSchematic}</span> ・ 数量不一致 ${view.bom.summary.qtyMismatch} ・ 単価なし ${view.bom.summary.noPrice} ・ 派生部品 ${view.bom.summary.derived} ・ 合計 ${yen(view.bom.summary.total)}
      ${!view.bom.summary.hasSchematic ? '<br><span class="rel-bad">この図面の部品表がまだクラウドにありません — 一度クラウドに保存してください</span>' : ""}
      ${!view.bom.summary.hasPanel && view.panel ? '<br><span class="rel-bad">Panel Studio 側の部品表がまだありません — Panel Studio で「ElectraCAD 連携 › 回路図の部品を取り込む」をしてクラウドに保存してください</span>' : ""}</div>
    <div class="rel-head" style="grid-template-columns:1fr 1fr 70px 70px 90px 110px"><span>型式</span><span>品名 / メーカー</span><span>回路図</span><span>盤</span><span>金額</span><span>状態</span></div>
    <div class="rel-rows" id="jbBom" style="max-height:260px;overflow:auto">${bomRows.length ? bomRows.map(l => `
      <div class="rel-row" style="grid-template-columns:1fr 1fr 70px 70px 90px 110px">
        <span class="mono">${escXML(l.model)}</span><span class="rel-dim">${escXML(l.name || "")}${l.maker ? ` / ${escXML(l.maker)}` : ""}</span>
        <span>${l.qtyEcad}</span><span>${l.qtyPanel}</span><span class="rel-dim">${l.amount != null ? yen(l.amount) : "—"}</span><span class="${stCls(l.st)}">${escXML(l.st)}</span>
      </div>`).join("") : '<div class="se-empty" style="padding:18px">部品表がまだありません</div>'}</div>
    ${view.myTasks.length ? `<div class="prop-sect">次にやること</div><ul style="margin:4px 0 0 18px;font-size:12.5px">${view.myTasks.map(t => `<li>${escXML(t)}</li>`).join("")}</ul>` : ""}
    <div class="prop-sect">Claude Duet に読ませる (案件まとめ)</div>
    <div class="prop-note" style="margin-top:0">案件の閲覧専用リンクは、電気・盤の進捗と突き合わせた部品表を 1 つで返します (JSON / ?format=md / ?format=csv)。Duet にはこのリンクの指示文を貼れば、両方の催促と購買のタスク起こしまでします。</div>
    <div class="prop-row" style="display:flex;gap:8px;align-items:center">
      <button class="btn-solid" id="jbShare">案件の閲覧専用リンクを発行</button>
      <input id="jbShareUrl" class="mono" readonly value="${escAttr(shares[job.id] || "")}" placeholder="発行するとここに URL が出ます (コピーされます)" style="flex:1"/>
    </div>` : `
    <div class="prop-note" style="margin-top:0">この図面はまだ Panel Studio の案件と紐づいていません。盤配置側の案件を選んで紐づけると、両方の進捗と部品表 (回路図の機器 × 盤に置いた機器) をまとめて見られ、Duet にも 1 本のリンクで渡せます。
      ${!App.project.cloudId ? "紐づけるとき、この図面もクラウドに保存されます。" : ""}</div>
    <div class="prop-row"><label>Panel Studio の案件</label>
      <select id="jbPeer" class="mono" style="width:100%">${peers.length ? peers.map(p => `<option value="${escAttr(p.id)}">${escXML(p.name)}${p.model ? ` (${escXML(p.model)})` : ""} — ${p.status === "done" ? "完了" : "設計中"} ・ ${escXML(p.updated_by || "")} ${fmt(p.updated_at)}</option>`).join("") : '<option value="">(Panel Studio のクラウド案件がまだありません — Panel Studio 側で「クラウドに保存」してください)</option>'}</select></div>
    <div class="prop-row"><label>案件名</label><input id="jbName" value="${escAttr(App.project.name)}" style="width:100%"/></div>`}
  </div>`);
  const foot = h(`<div style="display:flex;gap:8px;width:100%;flex-wrap:wrap">
    ${job ? `<button class="btn-solid" id="jbPull" ${view.panel ? "" : "disabled"}>盤図を取り込む (Panel Studio から送られた最新の盤図)</button>
      <button class="btn-solid" id="jbDuet">Duet の指示文をコピー (案件)</button>
      <button class="btn-solid" id="jbUnlink">紐づけを解除</button>` : `<button class="btn-solid primary" id="jbLink" ${peers.length ? "" : "disabled"}>紐づける</button>`}
    <span style="flex:1"></span>
    <button class="btn-solid" id="jbClose">閉じる</button>
  </div>`);
  const m = UI.openModal({ title: "案件 (Panel Studio 連携)", sub: "電気図面と盤配置を同じ案件として、進捗と部品表をまとめる", body, foot, wide: true });
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); UI.setMsg(`${what}をコピーしました`); }
    catch (e) { downloadFile(`${what}.txt`, text, "text/plain"); UI.setMsg(`${what}をファイルに保存しました (クリップボードが使えないため)`); }
  };
  foot.querySelector("#jbClose").addEventListener("click", m.close);
  const q = sel => body.querySelector(sel) || foot.querySelector(sel);
  if (!job) {
    q("#jbLink").addEventListener("click", async () => {
      const psId = q("#jbPeer").value;
      if (!psId) return;
      try { await cloudJobLink(psId, q("#jbName").value.trim()); m.close(); UI.openJob(); }
      catch (e) { alert("紐づけできませんでした: " + e.message); }
    });
    return;
  }
  q("#jbUnlink").addEventListener("click", async () => {
    if (!confirm("この図面と Panel Studio の案件の紐づけを解除しますか？ (図面も盤配置も消えません)")) return;
    try { await cloudJSON(`/api/jobs/${encodeURIComponent(job.id)}`, { method: "DELETE" }); m.close(); UI.openJob(); }
    catch (e) { alert("解除できませんでした: " + e.message); }
  });
  q("#jbPull").addEventListener("click", async () => {
    if (App.sim.running) { UI.setMsg("シミュレーション中は取り込みできません"); return; }
    try {
      const r = await cloudPullPanelSheets(job.ps_id);
      m.close();
      UI.toast(`Panel Studio の盤図 ${r.added} ページを差し込みました (${r.file})` + (r.replaced ? ` — 同じキャビネットの ${r.replaced} ページを置き換え` : ""), 6000);
    } catch (e) { alert("盤図を取り込めませんでした:\n" + e.message); }
  });
  q("#jbDuet").addEventListener("click", () => copy(cloudJobDuetPrompt(q("#jbShareUrl").value.trim()), "Duet の指示文 (案件)"));
  q("#jbShare").addEventListener("click", async () => {
    try {
      await cloudSave();                                   // 最新の進捗・部品表を載せてから発行
      const sh = await cloudShare("job", job.id, 365);
      shares[job.id] = sh.url;
      try { localStorage.setItem(JOB_SHARE_KEY, JSON.stringify(shares)); } catch (e) { /* 無視 */ }
      q("#jbShareUrl").value = sh.url;
      await copy(sh.url, "案件の公開リンク");
    } catch (e) { alert("リンクを発行できませんでした: " + e.message); }
  });
};

/* ══════════════ 共通セット (自作シンボル・パレットの棚) ══════════════
   自作シンボル (electracad.importedSyms)・自分で作った棚 (electracad.userCats)・記号の分類入れ替え
   (electracad.symCats) は「社内で 1 セット」のもの。ブラウザごと・URL ごとに別々に持つと、新しい PC や
   ブラウザで開いたときに空になる。そこでクラウド (/api/shared/<key>) に 1 セット置き、
     ・起動時に降ろす …… こちらが空なら丸ごと、前に合わせてから触っていなければ置き換え、
                          両方が変わっていれば id で併合 (同じ id はこちらを採る) して出し直す
     ・変えたら上げる …… 変更が止まって 20 秒で PUT。サーバーの版 (ver) が進んでいれば 409 → 降ろして併合して出し直す
   版 (ver) と「こちらに未送信の変更があるか (dirty)」は localStorage (electracad.shared.<key>) に覚える。
   file:// で開いたときは何もしない (Cloud.ok のときだけ) */
const SHARED_KEYS = ["symbols", "userCats", "symCats"];
const SHARED_LABEL = { symbols: "自作シンボル", userCats: "パレットの棚", symCats: "記号の分類" };
const SHARED_SYNC_MS = 20000;
const Shared = { on: false, syncing: false, lastAt: "", by: "", pending: false, error: "", applying: false, timer: null };
const sharedMetaKey = k => `electracad.shared.${k}`;
function sharedMeta(k) {
  try { const v = JSON.parse(localStorage.getItem(sharedMetaKey(k)) || "null"); if (v && typeof v.ver === "string") return { ver: v.ver, dirty: !!v.dirty }; } catch (e) { }
  return { ver: "", dirty: false };
}
function sharedMetaSave(k, m) { try { localStorage.setItem(sharedMetaKey(k), JSON.stringify(m)); } catch (e) { } }
const sharedAnyPending = () => SHARED_KEYS.some(k => sharedMeta(k).dirty);
/** いまの中身 */
function sharedSnapshot(k) {
  if (k === "symbols") return DB_SYMBOLS.filter(s => s.imported);
  if (k === "userCats") return { ...USER_CATS };
  return { ...SYM_CAT_OVR };
}
function sharedIsEmpty(k) {
  const v = sharedSnapshot(k);
  return Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;
}
function sharedValid(k, v) {
  if (k === "symbols") return Array.isArray(v) && v.every(s => s && typeof s.id === "string");
  return !!v && typeof v === "object" && !Array.isArray(v);
}
/** クラウドの中身をこちらへ当てる (replace: 向こうに無い自作シンボルはこちらからも消す。併合のときは false) */
function sharedApply(k, v, { replace = false } = {}) {
  Shared.applying = true;
  try {
    if (k === "symbols") {
      const incoming = new Map(v.map(s => [s.id, s]));
      if (replace) {
        for (let i = DB_SYMBOLS.length - 1; i >= 0; i--) {
          const s = DB_SYMBOLS[i];
          if (s.imported && !incoming.has(s.id)) { DB_SYMBOLS.splice(i, 1); delete SYMBOLS_BY_ID[s.id]; }
        }
      }
      v.forEach(sym => {
        const cur = SYMBOLS_BY_ID[sym.id];
        if (cur && !cur.imported) return;                       // 規格記号と同じ id は触らない
        const next = { ...sym, imported: true };
        if (cur) { Object.keys(cur).forEach(key => { delete cur[key]; }); Object.assign(cur, next); }   // 置いた機器が参照している実体を保つ
        else { DB_SYMBOLS.push(next); SYMBOLS_BY_ID[sym.id] = next; }
      });
      if (typeof saveImportedSymbols === "function") saveImportedSymbols();
    } else if (k === "userCats") {
      Object.keys(USER_CATS).forEach(key => { delete USER_CATS[key]; });
      Object.assign(USER_CATS, v);
      if (typeof userCatSave === "function") userCatSave();
    } else {
      Object.keys(SYM_CAT_OVR).forEach(key => { delete SYM_CAT_OVR[key]; });
      Object.assign(SYM_CAT_OVR, v);
      try { localStorage.setItem("electracad.symCats", JSON.stringify(SYM_CAT_OVR)); } catch (e) { }
    }
    if (typeof UI !== "undefined" && UI.buildPalette && document.getElementById("symTree")) UI.buildPalette();
  } finally { Shared.applying = false; }
}
/** 両方が変わっていたときの併合。同じ id はこちら (mine) を採り、向こうにしか無いものを足す */
function sharedMerge(k, mine, theirs) {
  if (k === "symbols") {
    const have = new Set(mine.map(s => s.id));
    return [...mine, ...theirs.filter(s => !have.has(s.id))];
  }
  return { ...theirs, ...mine };
}
async function sharedPull(k) {
  const r = await fetch(`${Cloud.base}/api/shared/${k}`, { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) { let msg = String(r.status); try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (e) { } throw new Error(msg); }
  const data = await r.json();
  if (!sharedValid(k, data)) throw new Error(`クラウドの${SHARED_LABEL[k]}の形が違います`);
  return { ver: r.headers.get("x-shared-ver") || "", updated_at: r.headers.get("x-shared-updated-at") || "", updated_by: r.headers.get("x-shared-updated-by") || "", data };
}
async function sharedPush(k, base) {
  const r = await fetch(`${Cloud.base}/api/shared/${k}`, { method: "PUT", cache: "no-store", headers: { "content-type": "application/json", "x-shared-base": base }, body: JSON.stringify(sharedSnapshot(k)) });
  if (r.status === 409) { let ver = ""; try { ver = (await r.json()).ver || ""; } catch (e) { } const e = new Error("conflict"); e.conflict = true; e.ver = ver; throw e; }
  if (!r.ok) { let msg = String(r.status); try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (e) { } throw new Error(msg); }
  return r.json();
}
/** 上げる。409 (別の人が先に更新) なら降ろして併合し、もらった版で出し直す (3 回まで) */
async function sharedPushRetry(k, base) {
  let b = base;
  for (let i = 0; ; i++) {
    try { return await sharedPush(k, b); }
    catch (e) {
      if (!e.conflict || i >= 2) throw e;
      const remote = await sharedPull(k);
      if (remote) { sharedApply(k, sharedMerge(k, sharedSnapshot(k), remote.data)); b = remote.ver; } else b = "";
    }
  }
}
/** 1 種類を合わせる → "none" | "pulled" | "pushed" | "merged" */
async function sharedSync(k) {
  const meta = sharedMeta(k);
  const remote = await sharedPull(k);
  const done = (res, how) => { sharedMetaSave(k, { ver: res.ver, dirty: false }); Object.assign(Shared, { lastAt: res.updated_at, by: res.updated_by, pending: sharedAnyPending() }); return how; };
  if (!remote) {
    if (sharedIsEmpty(k)) return "none";
    return done(await sharedPushRetry(k, ""), "pushed");
  }
  if (remote.ver === meta.ver) {
    if (!meta.dirty) return "none";
    return done(await sharedPushRetry(k, meta.ver), "pushed");
  }
  const known = meta.ver !== "";
  if (sharedIsEmpty(k) || (known && !meta.dirty)) {
    sharedApply(k, remote.data, { replace: true });
    sharedMetaSave(k, { ver: remote.ver, dirty: false });
    Object.assign(Shared, { lastAt: remote.updated_at, by: remote.updated_by, pending: sharedAnyPending() });
    return "pulled";
  }
  sharedApply(k, sharedMerge(k, sharedSnapshot(k), remote.data));
  return done(await sharedPushRetry(k, remote.ver), "merged");
}
/** 全種類を合わせる (起動時と、変更の 20 秒後)。失敗は Shared.error に出し、未送信の印は残す */
async function sharedSyncAll() {
  if (!Cloud.ok || Shared.syncing) return;
  Shared.syncing = true; Shared.error = "";
  try { for (const k of SHARED_KEYS) await sharedSync(k); }
  catch (e) { Shared.error = `共通セットを合わせられませんでした: ${e.message}`; }
  finally { Shared.syncing = false; Shared.pending = sharedAnyPending(); if (typeof UI !== "undefined" && UI.updateCloudBadge) UI.updateCloudBadge(); }
}
/** こちらを変えたときに呼ばれる (saveImportedSymbols / userCatSave / setSymCat から)。当てている最中は数えない */
function sharedTouch(k, delayMs = SHARED_SYNC_MS) {
  if (Shared.applying || !Shared.on) return;
  sharedMetaSave(k, { ...sharedMeta(k), dirty: true });
  Shared.pending = true;
  if (Shared.timer) clearTimeout(Shared.timer);
  Shared.timer = setTimeout(() => { Shared.timer = null; sharedSyncAll(); }, delayMs);
}
/** 起動時 (クラウドが使えると分かったあと) に呼ぶ。降ろし／上げてから見張る */
async function sharedStart() {
  Shared.on = true;
  await sharedSyncAll();
}
function sharedStatusText() {
  if (!Shared.on) return "";
  if (Shared.error) return Shared.error;
  if (Shared.syncing) return "合わせています…";
  if (Shared.pending) return "上げ待ち…";
  if (Shared.lastAt) return `同期済み (${Shared.lastAt.slice(0, 16).replace("T", " ")}${Shared.by ? " " + Shared.by : ""})`;
  return "クラウドにも、こちらにもまだありません";
}

/* ══════════════ まとめてクラウドに保存 ══════════════
   ブラウザの中の作業中の図面と設計完了履歴のうち、まだクラウドに無いものを全部クラウドの案件として置く。
   置いたものには cloudId を付けて覚えるので、もう一度押しても二重にならない。
   (引っ越しで持ってきた過去の図面を、ブラウザが消えても残る場所へ移すための口) */
function cloudSaveAllPending() {
  const wip = (typeof wipList === "function" ? wipList() : []).filter(r => r.saved !== false && !r.cloudId);
  // 履歴は図面を置いただけ (前の版のまとめて保存) でも、出図の記録が無ければ他のブラウザに出ない → 未保存に数える
  const rel = (typeof relList === "function" ? relList() : []).filter(r => r.saved !== false && (!r.cloudId || !r.cloudRelease));
  const desk = !!(typeof wipCurrent === "function" && !wipCurrent() && !App.project.cloudId && typeof migCurrentHasWork === "function" && migCurrentHasWork());
  return { wip: wip.length, rel: rel.length, desk: desk ? 1 : 0, total: wip.length + rel.length + (desk ? 1 : 0) };
}
async function cloudSaveAll() {
  if (!Cloud.ok) return null;
  const out = { wip: 0, releases: 0, records: 0, skipped: 0, errors: [] };
  // 今の図面が作業中に入っていなければ入れる (そのまま置く対象になる)。作業中のものは最新の中身をしまう
  if (typeof wipCurrent === "function" && typeof UI.wipSave === "function") {
    if (wipCurrent()) await UI.wipSave();
    else if (!App.project.cloudId && typeof migCurrentHasWork === "function" && migCurrentHasWork()) await UI.wipSave({ asNew: true });
  }
  const putOne = async (project, id, note) => {
    project.cloudId = id;
    if (project.demo) delete project.demo;
    return cloudJSON(`/api/projects/${encodeURIComponent(id)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, progress: null, bom: null, note }) });
  };
  for (const entry of wipList()) {
    if (entry.cloudId) { out.skipped++; continue; }
    try {
      const text = await relGetSnapshot(entry.id);
      if (!text) { out.errors.push(`${entry.name || entry.project}: 図面本体がありません`); continue; }
      const project = typeof text === "string" ? JSON.parse(text) : text;
      let id = project.cloudId;
      if (id) out.skipped++;                        // 図面本体が既にクラウドの案件 (前にクラウドから開いた/保存した) → 印だけ付ける
      else { id = cloudNewId(); await putOne(project, id, `まとめて保存 (作業中: ${entry.name || project.name || ""})`); out.wip++; }
      if (entry.id === wipCurrent()) App.project.cloudId = id;
      await relPutSnapshot(entry.id, project);
      wipSaveList(wipList().map(r => (r.id === entry.id ? { ...r, cloudId: id } : r)));
    } catch (e) { out.errors.push(`${entry.name || entry.project}: ${e.message}`); }
  }
  // 出図の記録 (他のブラウザはこれを見て履歴を降ろす)。version が空なら案件の最新 = まとめて保存で置いた図面
  const postRecord = async (entry, pid, version) => {
    const rid = String(entry.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || cloudNewId();
    await cloudJSON(`/api/projects/${encodeURIComponent(pid)}/releases`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: rid, project: entry.project || "", rev: entry.rev, seq: entry.seq, note: entry.note || "", pages: entry.pages,
        drcErr: entry.drcErr, drcWarn: entry.drcWarn, files: entry.files || [], version: version || "", extra: cloudRelExtra(entry) }) });
    return rid;
  };
  for (const entry of relList()) {
    if (entry.cloudId && entry.cloudRelease) { out.skipped++; continue; }
    try {
      if (entry.cloudId) {
        // 図面は置いてある (前の版のまとめて保存) が記録が無い → 記録だけ足す
        const rid = await postRecord(entry, entry.cloudId, entry.cloudVersion || "");
        relSaveList(relList().map(r => (r.id === entry.id ? { ...r, cloudRelease: rid } : r)));
        out.records++;
        continue;
      }
      const text = await relGetSnapshot(entry.id);
      if (!text) { out.errors.push(`${entry.project} rev${entry.rev}: 図面本体がありません`); continue; }
      const project = typeof text === "string" ? JSON.parse(text) : text;
      const id = cloudNewId();
      const res = await putOne(project, id, `まとめて保存 (設計完了 rev${entry.rev} ${entry.stamp || ""}: ${entry.project || project.name || ""})`);
      await relPutSnapshot(entry.id, project);
      const rid = await postRecord(entry, id, res && res.version);
      relSaveList(relList().map(r => (r.id === entry.id ? { ...r, cloudId: id, cloudRelease: rid, cloudVersion: (res && res.version) || "" } : r)));
      out.releases++;
    } catch (e) { out.errors.push(`${entry.project} rev${entry.rev}: ${e.message}`); }
  }
  if (typeof saveLocal === "function") saveLocal();
  return out;
}
/** まとめて保存の結果の文 */
const cloudSaveAllText = r => `作業中 ${r.wip} 件・設計完了履歴 ${r.releases} 件を置きました${r.records ? ` (出図の記録を ${r.records} 件足しました)` : ""}${r.skipped ? ` (置いてあった ${r.skipped} 件はそのまま)` : ""}${r.errors.length ? ` — ${r.errors.length} 件は置けませんでした: ${r.errors[0]}` : ""}`;

/* ══════════════ 設計完了履歴をクラウドから降ろす ══════════════
   出図の記録 (releases) はクラウドにあるが、履歴の一覧はブラウザの中のリスト。
   起動時に記録を見て、このブラウザに無い履歴を一覧に足す。図面本体はその場では取らず、
   「開く」「DXF」「JSON」で要るときに版 (version) から取る (relGetSnapshot)。
   こちらで「削除」した記録は覚えて (electracad.relHidden) 二度と足さない */
async function cloudPullReleases() {
  if (!Cloud.ok || typeof relList !== "function") return 0;
  const { releases } = await cloudJSON("/api/releases");
  const local = relList();
  const hidden = new Set(typeof relHidden === "function" ? relHidden() : []);
  const added = [];
  for (const r of releases || []) {
    if (!r || !r.id || hidden.has(r.id)) continue;
    if (local.some(e => e.cloudRelease === r.id || e.id === r.id || e.id === `cl_${r.id}`)) continue;
    const x = r.extra || {};
    const d = new Date(r.created_at || Date.now());
    added.push({
      id: `cl_${r.id}`, at: d.toISOString(), stamp: relStamp(d),
      project: r.project_name || "", rev: String(r.rev || "0"), seq: +r.seq || 1, by: x.by || r.created_by || "",
      note: r.note || "", pages: +r.pages || 0, devices: +x.devices || 0, wires: +x.wires || 0,
      drcErr: +r.drc_err || 0, drcWarn: +r.drc_warn || 0, dwgNos: x.dwgNos || [], pageNames: x.pageNames || [],
      files: r.files || [], folder: "", saved: true, fromCloud: true,
      cloudId: r.project_id, cloudRelease: r.id, cloudVersion: r.version || "",
    });
  }
  if (added.length) {
    const list = [...local, ...added].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    relSaveList(list);
    if (UI.updateReleaseBadge) UI.updateReleaseBadge();
  }
  return added.length;
}

UI.cloudSaveAll = async () => {
  const n = cloudSaveAllPending();
  if (!confirm(`このブラウザの中の作業中の図面 ${n.wip + n.desk} 件と設計完了履歴 ${n.rel} 件 (まだクラウドに無いもの) をクラウドに置きます。よろしいですか？ (置いたものは覚えるので、二重にはなりません)`)) return null;
  try {
    const r = await cloudSaveAll();
    UI.setMsg(`まとめてクラウドに保存しました — ${cloudSaveAllText(r)}`);
    return r;
  } catch (e) { alert("まとめて保存に失敗しました: " + e.message); return null; }
};
