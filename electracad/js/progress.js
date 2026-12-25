/* ═══════════════════════════════════════════════════════════════
   ElectraCAD Studio — 設計進捗レポートと Claude Duet 連携

   図面のデータから「どこまで終わっているか」を自動で判定し、レポート
   (Markdown + JSON) にする。レポートは Slack (Incoming Webhook) へ投稿でき、
   Claude Duet はコネクタ経由でその Slack チャンネルを読んで、毎朝の
   ブリーフィング・タスク・催促を出す (Duet 側の指示文もここで作る)。

   Webhook の URL は秘密なので図面ファイルには入れず、このブラウザの
   localStorage にだけ置く。
   ═══════════════════════════════════════════════════════════════ */
const PROG_KEY = "electracad.progress";          // { webhook, onRelease, onSave, channel }

function progressSettings() {
  try { return Object.assign({ webhook: "", onRelease: true, onSave: false, channel: "" }, JSON.parse(localStorage.getItem(PROG_KEY) || "{}")); }
  catch (e) { return { webhook: "", onRelease: true, onSave: false, channel: "" }; }
}
function progressSaveSettings(s) {
  try { localStorage.setItem(PROG_KEY, JSON.stringify(s)); } catch (e) { /* 容量超過は無視 */ }
}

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

/** Claude Duet のチャンネルに貼る指示文。進捗のブリーフィング・催促・設計完了後の
    タスク起こしをさせる。閲覧専用リンク (shareUrl) があればそれを毎朝読む指示にし、
    無ければ Slack のチャンネルを読む指示にする */
function progressDuetPrompt(channel, shareUrl) {
  const ch = channel || "#電気設計-進捗";
  const source = shareUrl
    ? `毎朝 8:30 に ${shareUrl}?format=md を読んでください (サインイン不要の閲覧専用リンク。設計 CAD (ElectraCAD) がクラウドに保存するたびに最新の「電気設計 進捗」に更新されます。JSON が欲しければ ?format=md を外す)。`
    : `Slack の ${ch} に、設計 CAD (ElectraCAD) が「電気設計 進捗」というレポートを投稿します。`;
  return `あなたは電気設計 (制御盤の電気図面) の進捗を見守るアシスタントです。
${source}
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

/** Slack Incoming Webhook へ投稿する。ブラウザからは CORS の事前確認に Slack が
    応えないので、no-cors で送る (応答は読めない。送信できたら true) */
async function progressPostSlack(text, webhook) {
  const url = webhook || progressSettings().webhook;
  if (!/^https:\/\/hooks\.slack\.com\//.test(url)) throw new Error("Slack の Webhook URL (https://hooks.slack.com/…) を設定してください");
  await fetch(url, { method: "POST", mode: "no-cors", body: JSON.stringify({ text }) });
  return true;
}

/** 設計完了のあとに呼ばれる (release.js)。設定が ON なら Slack へ完了を投稿 */
async function progressOnRelease(entry) {
  const s = progressSettings();
  if (!s.onRelease || !s.webhook) return false;
  const r = buildProgressReport();
  const md = progressMarkdown(r) + `\n\n:white_check_mark: *設計完了 (出図) しました* — ${entry.stamp} Rev ${entry.rev} 第 ${entry.seq} 版 / ${entry.pages} ページ / 出力 ${(entry.files || []).length} ファイル`;
  try { await progressPostSlack(md, s.webhook); return true; } catch (e) { return false; }
}

/** 上書き保存のたびに投稿 (設定 ON のときだけ)。失敗は黙って無視する (保存の邪魔をしない) */
function progressOnSave() {
  const s = progressSettings();
  if (!s.onSave || !s.webhook) return false;
  progressPostSlack(progressMarkdown(buildProgressReport()), s.webhook).catch(() => {});
  return true;
}

/* ── ダイアログ ── */
UI.openProgress = () => {
  const r = buildProgressReport();
  const s = progressSettings();
  const row = st => `<tr><td style="font-size:16px;text-align:center">${st.ok ? "✅" : "⬜"}</td><td><b>${escXML(st.name)}</b></td>
    <td>${st.ok ? '<span class="rel-ok">完了</span>' : `<span class="rel-bad">残り ${st.left} ${escXML(st.unit)}</span>`}</td>
    <td class="rel-dim" style="font-size:11.5px">${escXML(st.note || "")}</td></tr>`;
  const body = h(`<div>
    <div class="prop-note" style="margin-top:0">図面のデータから自動で判定します (手で ✓ は付けません)。図面を直せば進みます。
      <b>${r.done}/${r.total} ステップ完了 (${r.percent}%)</b></div>
    <table style="width:100%;border-collapse:collapse;font-size:12.5px" id="pgSteps"><tbody>${r.steps.map(row).join("")}</tbody></table>
    ${r.myTasks.length ? `<div class="prop-sect">次にやること</div><ul style="margin:4px 0 0 18px;font-size:12.5px">${r.myTasks.map(t => `<li>${escXML(t)}</li>`).join("")}</ul>` : ""}
    <div class="prop-sect">Claude Duet 連携 (Slack 経由)</div>
    <div class="prop-row"><label>Slack Incoming Webhook URL <span class="rp-dim">(このブラウザにだけ保存。図面ファイルには入りません)</span></label>
      <input id="pgHook" class="mono" value="${escAttr(s.webhook)}" placeholder="https://hooks.slack.com/services/…"/></div>
    <div class="prop-grid2">
      <div class="prop-row"><label>Slack のチャンネル名 <span class="rp-dim">(Duet の指示文に使う)</span></label><input id="pgChan" class="mono" value="${escAttr(s.channel)}" placeholder="#電気設計-進捗"/></div>
      <div class="prop-row"><label class="chk" style="margin-top:18px"><input type="checkbox" id="pgOnRel"${s.onRelease ? " checked" : ""}/><span>設計完了のときに自動で投稿</span></label></div>
    </div>
    <div class="prop-row"><label class="chk"><input type="checkbox" id="pgOnSave"${s.onSave ? " checked" : ""}/><span>上書き保存のたびに投稿 (にぎやかになるので通常は OFF)</span></label></div>
    <div class="prop-note">Duet 側: 「新しいチャンネル」を作り、Slack コネクタで上のチャンネルを読ませ、下の指示文を貼ります。Duet が毎朝のブリーフィングに進捗を入れ、停滞を催促し、設計完了したら購買・製作・客先提出のタスクを起こします。</div>
    ${(typeof Cloud !== "undefined" && Cloud.ok) ? `<div class="prop-sect">進捗の公開リンク (クラウド)</div>
    <div class="prop-note" style="margin-top:0">クラウドに保存するたびに進捗も保存されます。閲覧専用リンクを発行すると、サインイン無しで最新の進捗 (JSON / Markdown) を読めます。発行済みなら「Duet の指示文をコピー」はこのリンクを毎朝読む指示になります (Slack を介さない)。</div>
    <div class="prop-row" style="display:flex;gap:8px;align-items:center">
      <button class="btn-solid" id="pgShare" title="${App.project.cloudId ? "最新の進捗を保存してから発行します" : "先にクラウドに保存してから発行します"}">閲覧専用リンクを発行</button>
      <input id="pgShareUrl" class="mono" readonly value="${escAttr((App.project.cloudId && progressShareUrls()[App.project.cloudId]) || "")}" placeholder="発行するとここに URL が出ます (コピーされます)" style="flex:1"/>
    </div>` : ""}
  </div>`);
  const foot = h(`<div style="display:flex;gap:8px;width:100%;flex-wrap:wrap">
    <button class="btn-solid" id="pgCopyMd">レポートをコピー (Markdown)</button>
    <button class="btn-solid" id="pgJson">JSON を保存</button>
    <button class="btn-solid" id="pgDuet">Duet の指示文をコピー</button>
    <span style="flex:1"></span>
    <button class="btn-solid" id="pgClose">閉じる</button>
    <button class="btn-solid primary" id="pgPost">Slack に投稿</button>
  </div>`);
  const m = UI.openModal({ title: "設計進捗", sub: "自動判定のチェックリストと Claude Duet 連携", body, foot, wide: true });
  const save = () => {
    const ns = { webhook: body.querySelector("#pgHook").value.trim(), channel: body.querySelector("#pgChan").value.trim(),
      onRelease: body.querySelector("#pgOnRel").checked, onSave: body.querySelector("#pgOnSave").checked };
    progressSaveSettings(ns);
    return ns;
  };
  body.querySelectorAll("input").forEach(el => el.addEventListener("change", save));
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); UI.setMsg(`${what}をコピーしました`); }
    catch (e) { downloadFile(`${what}.txt`, text, "text/plain"); UI.setMsg(`${what}をファイルに保存しました (クリップボードが使えないため)`); }
  };
  foot.querySelector("#pgCopyMd").addEventListener("click", () => copy(progressMarkdown(r), "進捗レポート"));
  foot.querySelector("#pgJson").addEventListener("click", () => downloadFile(`${App.project.name}_進捗.json`, JSON.stringify(r, null, 1)));
  const shareUrlNow = () => { const el = body.querySelector("#pgShareUrl"); return el ? el.value.trim() : ""; };
  foot.querySelector("#pgDuet").addEventListener("click", () => copy(progressDuetPrompt(save().channel, shareUrlNow()), "Duet の指示文"));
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
  foot.querySelector("#pgPost").addEventListener("click", async () => {
    const ns = save();
    try { await progressPostSlack(progressMarkdown(r), ns.webhook); UI.setMsg("Slack に進捗を投稿しました"); }
    catch (e) { alert(e.message); }
  });
};
