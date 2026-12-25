/* ═══════════════════════════════════════════════════════════════
   ElectraCAD Studio — 設計進捗レポートと Claude Duet 連携

   図面のデータから「どこまで終わっているか」を自動で判定し、レポート
   (Markdown + JSON) にする。レポートはクラウドに保存するたびに一緒に保存され、
   閲覧専用リンク (/share/…、サインイン不要) で Claude Duet が毎朝読む。
   Duet 側に貼る指示文もここで作る。Panel Studio との案件の紐づけ (両方の進捗と
   部品表の突き合わせ) は cloud.js の UI.openJob。
   ═══════════════════════════════════════════════════════════════ */

/** 設計進捗: ステップごとの残件を図面から数える。手で付ける ✓ は持たない —
    図面が直れば自動で進む (EPLAN のプロジェクトチェックの考え方) */
function buildProgressReport() {
  const pages = App.project.pages;
  const drawing = pages.filter(isDrawingPage);
  const meta = projectMeta();
  const issues = runDRC();
  const errs = issues.filter(i => i.sev === "err"), warns = issues.filter(i => i.sev !== "err");
  // 型式なし: 購買部品なのに型式が無い機器 (記号の既定の型式も無い)
  const noType = [];
  const unlinkedTerms = [];
  const noIo = [];
  let nDev = 0, nWire = 0;
  drawing.forEach(pg => {
    nWire += (pg.wires || []).length;
    (pg.devices || []).forEach(dev => {
      if (dev.linkTo) return;
      nDev++;
      const sym = symOf(dev.sym);
      if (!sym) return;
      const base = sym.stretchOf || sym.id;
      if (isTerminalDev(dev)) {
        if (!(dev.props && dev.props.strip)) unlinkedTerms.push({ page: pg, dev });
        return;
      }
      if (BOM_EXCLUDE.has(base) || sym.noDrc || sym.pageRef || sym.gotoRef) return;
      if (!(dev.typeRef || sym.typ)) noType.push({ page: pg, dev });
      // 入出力結線図の機能欄 (コメント) が空の点
      if (sym.fnRows && sym.ioSheet) {
        const fn = (dev.props && dev.props.fn) || {};
        const pins = symFnPins(sym);
        const filled = pins.filter(p => fn[p.n]).length;
        if (filled < pins.length) noIo.push({ page: pg, dev, missing: pins.length - filled });
      }
    });
  });
  const strips = projectStrips();
  const stripsPage = pages.some(pg => pg.kind === "strips");
  const releases = relList().filter(r => r.project === App.project.name);
  const last = releases[0] || null;
  const steps = [
    { key: "circuit", name: "回路図", left: errs.length, unit: "件のエラー", ok: drawing.length > 0 && errs.length === 0,
      note: drawing.length ? `${drawing.length} ページ / 機器 ${nDev} / 配線 ${nWire}` : "回路ページがありません" },
    { key: "io", name: "I/O 割付", left: noIo.reduce((a, r) => a + r.missing, 0), unit: "点が未記入", ok: noIo.length === 0,
      note: noIo.length ? noIo.map(r => `${displayTag(r.dev) || symOf(r.dev.sym).name} (${r.missing})`).slice(0, 5).join("、") : "" },
    { key: "parts", name: "部品選定 (型式)", left: noType.length, unit: "台が型式なし", ok: noType.length === 0,
      note: noType.slice(0, 8).map(r => displayTag(r.dev) || symOf(r.dev.sym).name).join("、") },
    { key: "terminals", name: "端子台", left: unlinkedTerms.length, unit: "点が未紐づけ", ok: unlinkedTerms.length === 0 && (strips.length === 0 || stripsPage),
      note: strips.length ? `端子台 ${strips.length} 件${stripsPage ? "・配列ページあり" : "・配列ページなし"}` : "端子台の定義なし" },
    { key: "drc", name: "検図 (DRC)", left: warns.length, unit: "件の警告", ok: errs.length === 0,
      note: `エラー ${errs.length} / 警告 ${warns.length}` },
    { key: "sign", name: "署名 (設計・検図)", left: [meta.designer, meta.checker].filter(v => !v).length, unit: "欄が空", ok: !!(meta.designer && meta.checker),
      note: `設計 ${meta.designer || "—"} / 検図 ${meta.checker || "—"} / 承認 ${meta.approver || "—"}` },
    { key: "release", name: "設計完了 (出図)", left: last ? 0 : 1, unit: "回 (未出図)", ok: !!last,
      note: last ? `${last.stamp} Rev ${last.rev} (第 ${last.seq} 版)` : "まだ出図していません" },
  ];
  const done = steps.filter(s => s.ok).length;
  const bom = buildBOM();
  const rows = bom.rows || bom;
  const myTasks = [];
  if (!meta.checker) myTasks.push("検図者を決めて署名欄に入れる");
  if (steps.find(s => s.key === "parts").left) myTasks.push(`型式なしの機器 ${noType.length} 台の型式を決める`);
  if (unlinkedTerms.length) myTasks.push(`端子 ${unlinkedTerms.length} 点を端子台に紐づける`);
  if (errs.length) myTasks.push(`検図エラー ${errs.length} 件を直す`);
  if (!errs.length && !last && drawing.length) myTasks.push("設計完了 (出図) を実行する");
  return {
    project: App.project.name, dwgNo: meta.dwgNo || "", rev: meta.rev || "0",
    at: new Date().toISOString(), pages: pages.length, drawingPages: drawing.length, devices: nDev, wires: nWire,
    bomLines: rows.length, steps, done, total: steps.length, percent: Math.round(done / steps.length * 100),
    myTasks, drcErrors: errs.slice(0, 10).map(i => `${i.page ? "p" + i.page + " " : ""}${i.rule ? i.rule + ": " : ""}${i.msg}`),
  };
}

/** レポートの Markdown (Slack / Duet が読む文面) */
function progressMarkdown(r) {
  const mark = s => (s.ok ? "✅" : "⬜");
  const lines = [
    `*電気設計 進捗* — ${r.project}${r.dwgNo ? ` (${r.dwgNo})` : ""} Rev ${r.rev}`,
    `${r.done}/${r.total} ステップ完了 (${r.percent}%) ・ ${r.drawingPages} 回路ページ / 機器 ${r.devices} / 配線 ${r.wires} / 部品表 ${r.bomLines} 行`,
    "",
    ...r.steps.map(s => `${mark(s)} ${s.name}: ${s.ok ? "完了" : `残り ${s.left} ${s.unit}`}${s.note ? ` — ${s.note}` : ""}`),
  ];
  if (r.myTasks.length) lines.push("", "*次にやること*", ...r.myTasks.map(t => `• ${t}`));
  if (r.drcErrors.length) lines.push("", "*検図エラー (先頭 10 件)*", ...r.drcErrors.map(t => `• ${t}`));
  lines.push("", `_ElectraCAD V${APP_VERSION} ・ ${r.at.slice(0, 16).replace("T", " ")} UTC_`);
  return lines.join("\n");
}

/** 発行した進捗の閲覧専用リンクを案件 (cloudId) ごとに覚えておく (このブラウザだけ)。
    Duet の指示文に埋め、ダイアログを開き直したときにも出す */
const PROG_SHARE_KEY = "ecad.progressShares";
function progressShareUrls() {
  try { return JSON.parse(localStorage.getItem(PROG_SHARE_KEY) || "{}") || {}; } catch (e) { return {}; }
}
function progressRememberShare(cloudId, url) {
  if (!cloudId || !url) return;
  const all = progressShareUrls(); all[cloudId] = url;
  try { localStorage.setItem(PROG_SHARE_KEY, JSON.stringify(all)); } catch (e) { /* 容量超過は無視 */ }
}

/** Claude Duet に貼る指示文。閲覧専用リンク (shareUrl) を毎朝読み、進捗のブリーフィング・
    催促・設計完了後のタスク起こしをさせる。リンクが未発行なら差し込み欄を残す */
function progressDuetPrompt(shareUrl) {
  const link = shareUrl || "<設計進捗ダイアログで発行した閲覧専用リンク>";
  return `あなたは電気設計 (制御盤の電気図面) の進捗を見守るアシスタントです。
毎朝 8:30 に ${link}?format=md を読んでください (サインイン不要の閲覧専用リンク。設計 CAD (ElectraCAD) がクラウドに保存するたびに最新の「電気設計 進捗」に更新されます。JSON が欲しければ ?format=md を外す)。
レポートは案件ごとに、次の 7 ステップの完了/残件を書いています:
回路図 (検図エラー 0 で完了) / I/O 割付 / 部品選定 (型式) / 端子台 / 検図 (DRC) / 署名 / 設計完了 (出図)。
「次にやること」はその時点で私がやるべき作業です。

やってほしいこと:
1. 毎朝のブリーフィングに、案件ごとの最新レポートから「完了率・残っているステップ・次にやること」を 3 行以内で入れる。
2. 同じ案件で 2 日以上、検図エラーや型式なしが減っていなければ、その件だけ短く催促する。
3. レポートに「設計完了 (出図): 完了」が出たら、その案件のタスクとして
   「購買へ部品表 (BOM) を渡す」「製作 (盤組立) へ図面を渡す」「客先へ図面を提出する」を起こし、必要なら下書きを作って私に確認する。
4. 私が「○○の進捗は?」と聞いたら、最新レポートを要約して答える。
5. レポートの無い案件については推測で話さない。`;
}

/* ── ダイアログ ── */
UI.openProgress = () => {
  const r = buildProgressReport();
  const cloud = typeof Cloud !== "undefined" && Cloud.ok;
  const row = st => `<tr style="border-top:1px solid var(--line)"><td style="padding:5px 6px;width:22px">${st.ok ? "✅" : "⬜"}</td>
    <td style="padding:5px 6px"><b>${escXML(st.name)}</b></td>
    <td>${st.ok ? '<span class="rel-ok">完了</span>' : `<span class="rel-bad">残り ${st.left} ${escXML(st.unit)}</span>`}</td>
    <td class="rel-dim" style="font-size:11.5px">${escXML(st.note || "")}</td></tr>`;
  const body = h(`<div>
    <div class="prop-note" style="margin-top:0">図面のデータから自動で判定します (手で ✓ は付けません)。図面を直せば進みます。
      <b>${r.done}/${r.total} ステップ完了 (${r.percent}%)</b></div>
    <table style="width:100%;border-collapse:collapse;font-size:12.5px" id="pgSteps"><tbody>${r.steps.map(row).join("")}</tbody></table>
    ${r.myTasks.length ? `<div class="prop-sect">次にやること</div><ul style="margin:4px 0 0 18px;font-size:12.5px">${r.myTasks.map(t => `<li>${escXML(t)}</li>`).join("")}</ul>` : ""}
    <div class="prop-sect">Claude Duet に読ませる</div>
    ${cloud ? `<div class="prop-note" style="margin-top:0">クラウドに保存するたびに進捗も保存されます。<b>閲覧専用リンク</b>はサインイン無しで最新の進捗 (JSON / Markdown) を返すので、
      「Duet の指示文をコピー」で得た文を Duet に貼れば毎朝読んでまとめ・催促・設計完了後のタスク起こしをします。盤設計 (Panel Studio) とまとめて読ませるなら「案件 (Panel Studio 連携)…」から案件のリンクを発行してください。</div>
    <div class="prop-row" style="display:flex;gap:8px;align-items:center">
      <button class="btn-solid" id="pgShare" title="${App.project.cloudId ? "最新の進捗を保存してから発行します" : "先にクラウドに保存してから発行します"}">閲覧専用リンクを発行</button>
      <input id="pgShareUrl" class="mono" readonly value="${escAttr((App.project.cloudId && progressShareUrls()[App.project.cloudId]) || "")}" placeholder="発行するとここに URL が出ます (コピーされます)" style="flex:1"/>
    </div>` : `<div class="prop-note" style="margin-top:0">Duet に自動で読ませるには、社内のクラウド (https の配信) から開いてください。file:// で開いているときは「レポートをコピー」で Markdown を手で渡せます。</div>`}
  </div>`);
  const foot = h(`<div style="display:flex;gap:8px;width:100%;flex-wrap:wrap">
    <button class="btn-solid" id="pgCopyMd">レポートをコピー (Markdown)</button>
    <button class="btn-solid" id="pgDuet">Duet の指示文をコピー</button>
    ${cloud ? `<button class="btn-solid" id="pgJob">案件 (Panel Studio 連携)…</button>` : ""}
    <span style="flex:1"></span>
    <button class="btn-solid primary" id="pgClose">閉じる</button>
  </div>`);
  const m = UI.openModal({ title: "設計進捗", sub: "自動判定のチェックリストと Claude Duet 連携", body, foot, wide: true });
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); UI.setMsg(`${what}をコピーしました`); }
    catch (e) { downloadFile(`${what}.txt`, text, "text/plain"); UI.setMsg(`${what}をファイルに保存しました (クリップボードが使えないため)`); }
  };
  const shareUrlNow = () => { const el = body.querySelector("#pgShareUrl"); return el ? el.value.trim() : ""; };
  foot.querySelector("#pgCopyMd").addEventListener("click", () => copy(progressMarkdown(r), "進捗レポート"));
  foot.querySelector("#pgDuet").addEventListener("click", () => copy(progressDuetPrompt(shareUrlNow()), "Duet の指示文"));
  const jobBtn = foot.querySelector("#pgJob");
  if (jobBtn) jobBtn.addEventListener("click", () => { m.close(); UI.openJob(); });
  const shareBtn = body.querySelector("#pgShare");
  if (shareBtn) shareBtn.addEventListener("click", async () => {
    try {
      await cloudSave();                                   // 最新の進捗を載せてから発行 (未保存なら案件 id もここで付く)
      const sh = await cloudShare("progress", App.project.cloudId, 365);
      progressRememberShare(App.project.cloudId, sh.url);
      body.querySelector("#pgShareUrl").value = sh.url;
      await copy(sh.url, "進捗の公開リンク");
    } catch (e) { alert("リンクを発行できませんでした: " + e.message); }
  });
  foot.querySelector("#pgClose").addEventListener("click", m.close);
};
