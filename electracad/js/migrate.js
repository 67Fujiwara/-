/* ═══════════════════════════════════════════════════════════════
   ElectraCAD Studio — ブラウザのデータを丸ごと引っ越す (書き出し / 読み込み)

   自作シンボル・自動保存の図面・設計完了履歴・作業中の図面・設定は、どれも
   「開いた URL ごと・ブラウザごと」の保存領域 (localStorage / IndexedDB) に入る。
   ダウンロードした HTML (file://) からクラウドの URL へ移るとき、別の PC へ移るとき、
   ブラウザを替えるときに、それらを 1 つの JSON にまとめて持ち出し、移った先で戻す。

   ・書き出し … electracad.* / ecad.* の localStorage と、IndexedDB の図面本体 (履歴・
                作業中・自動保存のスナップショット) をそのまま 1 ファイルに
   ・読み込み … 足りないものを足す (履歴・作業中・自作シンボルは id で突き合わせて
                無いものだけ、設定は無い項目だけ)。いまの図面だけは人が選ぶ:
                置き換えるか、読み込んだ図面を「作業中」に入れて今の図面を残すか。
                反映のためにページを読み直す。その間の自動保存は止める (App._migrating)。
   ═══════════════════════════════════════════════════════════════ */
"use strict";

const MIG_FORMAT = "electracad/browser-data";
const MIG_VERSION = 1;
const MIG_LS_PREFIXES = ["electracad.", "ecad."];
/* 配列で持つキーと、要素の見分け方 (id)。読み込みでは無い id だけ足す */
const MIG_LIST_KEYS = { [REL_KEY]: "id", [WIP_LIST_KEY]: "id", "electracad.importedSyms": "id" };
const MIG_TIMEOUT = 4000;

/** IndexedDB にある図面本体の id を全部 (使えなければ空) */
async function migSnapshotIds() {
  try {
    const db = await relOpenDB();
    return await relWithTimeout(new Promise((res, rej) => {
      const tx = db.transaction(REL_STORE, "readonly");
      const rq = tx.objectStore(REL_STORE).getAllKeys();
      rq.onsuccess = () => res((rq.result || []).map(String));
      rq.onerror = () => rej(rq.error);
    }), MIG_TIMEOUT);
  } catch (e) { return []; }
}
/** 図面本体を直列化済みの文字列のまま取る (parse → stringify の往復をしない) */
async function migGetRaw(id) {
  try {
    const db = await relOpenDB();
    const v = await relWithTimeout(new Promise((res, rej) => {
      const tx = db.transaction(REL_STORE, "readonly");
      const rq = tx.objectStore(REL_STORE).get(id);
      rq.onsuccess = () => res(rq.result || null);
      rq.onerror = () => rej(rq.error);
    }), MIG_TIMEOUT);
    if (typeof v === "string" && v) return v;
  } catch (e) { /* localStorage を見る */ }
  try { return localStorage.getItem(REL_LS_PREFIX + id) || null; } catch (e) { return null; }
}
function migOrigin() {
  try { return location.protocol === "file:" ? "file" : location.origin; } catch (e) { return ""; }
}

/** このブラウザの中身を 1 つにまとめる */
async function migCollect() {
  const ls = {}, snapshots = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!MIG_LS_PREFIXES.some(p => k.startsWith(p))) continue;
      const v = localStorage.getItem(k);
      if (v == null) continue;
      // localStorage へ退避された図面本体は、IndexedDB の分と同じ扱い (snapshots) にそろえる
      if (k.startsWith(REL_LS_PREFIX)) snapshots[k.slice(REL_LS_PREFIX.length)] = v;
      else ls[k] = v;
    }
  } catch (e) { /* localStorage が使えない */ }
  const ids = new Set([...(await migSnapshotIds()), ...relList().map(r => r.id), ...wipList().map(r => r.id), AUTOSAVE_ID]);
  for (const id of ids) {
    if (snapshots[id]) continue;
    const raw = await migGetRaw(id);
    if (raw) snapshots[id] = raw;
  }
  const data = { format: MIG_FORMAT, version: MIG_VERSION, appVersion: APP_VERSION, exportedAt: new Date().toISOString(),
    from: migOrigin(), localStorage: ls, snapshots };
  data.counts = migCounts(data);
  return data;
}
function migParseList(text) {
  try { const v = JSON.parse(text || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
/** 件数 (ダイアログと読み込み後の報告に使う) */
function migCounts(data) {
  const ls = data.localStorage || {};
  const snaps = data.snapshots || {};
  const projectText = snaps[AUTOSAVE_ID] || ls[LS_KEY] || "";
  let projectName = "";
  try { const p = JSON.parse(projectText); projectName = (p && p.name) || ""; } catch (e) { /* 無い */ }
  return {
    symbols: migParseList(ls["electracad.importedSyms"]).length,
    releases: migParseList(ls[REL_KEY]).length,
    wips: migParseList(ls[WIP_LIST_KEY]).length,
    snapshots: Object.keys(snaps).length,
    settings: Object.keys(ls).filter(k => !(k in MIG_LIST_KEYS) && k !== LS_KEY && k !== LS_KEY + ".ok").length,
    project: !!projectText, projectName,
  };
}
function migValidate(data) {
  if (!data || typeof data !== "object") return "JSON が読めません";
  if (data.format !== MIG_FORMAT) return `format が違います (「${MIG_FORMAT}」のみ受け付け。読んだ値: ${JSON.stringify(data.format)})`;
  if (data.version !== MIG_VERSION) return `version が違います (${MIG_VERSION} のみ受け付け。読んだ値: ${JSON.stringify(data.version)})`;
  if (!data.localStorage || typeof data.localStorage !== "object") return "localStorage の中身がありません";
  if (!data.snapshots || typeof data.snapshots !== "object") return "図面本体 (snapshots) がありません";
  return null;
}
/** いまの図面に中身があるか (置き換えるかを聞くかどうか) */
function migCurrentHasWork() {
  const p = App.project;
  if (!p || !p.pages || p.demo) return false;   // 何も無いときの見本の図面は「中身なし」
  return p.pages.some(pg => (pg.devices || []).length || (pg.wires || []).length || (pg.texts || []).length) ||
    (p.name && p.name !== "無題プロジェクト");
}
/** 同じ図面か (名前と規模で見る)。読み込みを繰り返しても「作業中」に同じ図面を何度も入れないため */
function migSameDrawing(a, b) {
  if (!a || !b) return false;
  const sa = wipStats(a), sb = wipStats(b);
  return (a.name || "") === (b.name || "") && sa.pages === sb.pages && sa.devices === sb.devices && sa.wires === sb.wires;
}
/** 1 つのキーの併合。配列は id で足す、オブジェクトは無い項目だけ足す、それ以外は今の値を守る */
function migMergeValue(key, cur, inc, added) {
  if (cur == null) return inc;
  if (key in MIG_LIST_KEYS) {
    const idKey = MIG_LIST_KEYS[key];
    const a = migParseList(cur), b = migParseList(inc);
    const have = new Set(a.map(x => x && x[idKey]));
    const extra = b.filter(x => x && !have.has(x[idKey]));
    if (!extra.length) return cur;
    if (key === "electracad.importedSyms") added.symbols += extra.length;
    else if (key === REL_KEY) added.releases += extra.length;
    else added.wips += extra.length;
    // 履歴・作業中は新しい順に並んでいる。足した分は後ろへ (読み込み前の並びを崩さない)
    return JSON.stringify(key === "electracad.importedSyms" ? [...a, ...extra] : [...a, ...extra]);
  }
  try {
    const a = JSON.parse(cur), b = JSON.parse(inc);
    if (a && b && typeof a === "object" && !Array.isArray(a) && typeof b === "object" && !Array.isArray(b)) {
      const merged = { ...b, ...a };
      if (Object.keys(merged).length === Object.keys(a).length) return cur;
      added.settings++;
      return JSON.stringify(merged);
    }
  } catch (e) { /* 文字列・数値はそのまま */ }
  return cur;
}
/**
 * 読み込む。opts.replaceCurrent: いまの図面を読み込んだ図面で置き換える。
 * false なら今の図面はそのまま、読み込んだ図面は「作業中」に入れる。
 * 返り値は足した件数。反映には location.reload() が要る (呼び出し側で)
 */
async function migApply(data, opts = {}) {
  const err = migValidate(data);
  if (err) throw new Error(err);
  App._migrating = true;                       // ここから読み直しまで、今の図面で自動保存を上書きしない
  clearTimeout(_autosaveTimer);
  const added = { symbols: 0, releases: 0, wips: 0, settings: 0, snapshots: 0, project: false, stashed: "" };
  const ls = data.localStorage, snaps = data.snapshots;
  for (const [k, v] of Object.entries(ls)) {
    if (k === LS_KEY || k === LS_KEY + ".ok" || typeof v !== "string") continue;
    if (!MIG_LS_PREFIXES.some(p => k.startsWith(p))) continue;
    let cur = null;
    try { cur = localStorage.getItem(k); } catch (e) { /* 読めない */ }
    const merged = migMergeValue(k, cur, v, added);
    if (cur == null && !(k in MIG_LIST_KEYS)) added.settings++;
    if (cur == null && k === "electracad.importedSyms") added.symbols += migParseList(v).length;
    if (cur == null && k === REL_KEY) added.releases += migParseList(v).length;
    if (cur == null && k === WIP_LIST_KEY) added.wips += migParseList(v).length;
    if (merged !== cur) { try { localStorage.setItem(k, merged); } catch (e) { /* 容量超過 */ } }
  }
  for (const [id, text] of Object.entries(snaps)) {
    if (id === AUTOSAVE_ID || typeof text !== "string" || !text) continue;
    if (await migGetRaw(id)) continue;          // 既にあるものは触らない
    if (await relPutSnapshot(id, text)) added.snapshots++;
  }
  // いまの図面 (自動保存)
  const projectText = snaps[AUTOSAVE_ID] || ls[LS_KEY] || "";
  if (projectText) {
    let proj = null;
    try { proj = JSON.parse(projectText); } catch (e) { proj = null; }
    if (proj && proj.pages && proj.pages.length) {
      if (opts.replaceCurrent || !migCurrentHasWork()) {
        try {
          if (projectText.length < LS_TRY_MAX) { localStorage.setItem(LS_KEY, projectText); localStorage.setItem(LS_KEY + ".ok", "1"); }
          else localStorage.setItem(LS_KEY + ".ok", "0");
        } catch (e) { try { localStorage.setItem(LS_KEY + ".ok", "0"); } catch (e2) { } }
        await relPutSnapshot(AUTOSAVE_ID, projectText);
        added.project = true;
      } else if (migSameDrawing(proj, App.project)) {
        // 読み込む図面がいまの図面そのもの (同じファイルを 2 回読んだ) — 何もしない
      } else {
        // 今の図面を残し、読み込んだ図面は作業中の枠へ (同じ図面が既に作業中にあれば入れない)
        let dup = false;
        for (const w of wipList()) {
          const t = await migGetRaw(w.id);
          let wp = null;
          try { wp = t && JSON.parse(t); } catch (e) { wp = null; }
          if (migSameDrawing(proj, wp)) { dup = true; break; }
        }
        if (dup) return added;
        const id = "wip_mig" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
        const name = `${proj.name || "無題プロジェクト"} (引っ越し前の図面)`;
        if (await relPutSnapshot(id, projectText)) {
          const list = wipList();
          list.unshift({ id, name, at: new Date().toISOString(), project: proj.name || "", ...wipStats(proj), saved: true });
          wipSaveList(list);
          added.wips++;
          added.stashed = name;
        }
      }
    }
  }
  return added;
}
function migStamp() {
  const d = new Date(), p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
async function migExportFile() {
  const data = await migCollect();
  downloadFile(`ElectraCAD_ブラウザデータ_${migStamp()}.json`, JSON.stringify(data));
  return data;
}
function migCountText(c) {
  return `自作シンボル ${c.symbols} 件 / 設計完了履歴 ${c.releases} 件 / 作業中の図面 ${c.wips} 件 / 設定 ${c.settings} 件` +
    (c.project ? ` / いまの図面「${c.projectName || "無題プロジェクト"}」` : " / いまの図面なし");
}

/* ── ダイアログ ── */
UI.migrateData = async () => {
  const here = migOrigin();
  const body = h(`<div>
    <div class="prop-note" style="margin-top:0">
      自作シンボル・設計完了履歴・作業中の図面・いまの図面・設定は、<b>開いた URL ごと・ブラウザごと</b>に
      ブラウザの中へ保存されています (${here === "file" ? "いまはダウンロードした HTML (file://) の領域" : "いまは " + escXML(here) + " の領域"})。
      クラウドの URL へ移るとき・別の PC やブラウザへ移るときは、ここで 1 ファイルに書き出し、移った先で読み込んでください。
    </div>
    <div class="prop-note" id="mgCounts">このブラウザの中身: 数えています…</div>
    <div class="prop-note">
      <b>読み込み</b>は足りないものを足すだけです (同じ id の履歴・作業中・シンボルは二重にならず、設定は無い項目だけ)。
      いまの図面だけは、置き換えるか・今の図面を残して読み込んだ図面を「作業中」に入れるかを選べます。読み込んだあとはページを読み直します。
    </div>
    <input type="file" id="mgFile" accept="application/json,.json" style="display:none">
  </div>`);
  const foot = h(`<div style="display:flex;gap:10px;width:100%">
    <button class="btn-solid" id="mgExport">書き出す (JSON)</button>
    <button class="btn-solid" id="mgImport">読み込む…</button>
    <span style="flex:1"></span>
    <button class="btn-solid" id="mgClose">閉じる</button>
  </div>`);
  const m = UI.openModal({ title: "ブラウザのデータを引っ越す", sub: "自作シンボル・履歴・作業中・いまの図面・設定を 1 ファイルで", body, foot });
  const counts = migCounts(await migCollect());
  body.querySelector("#mgCounts").innerHTML = `このブラウザの中身: ${escXML(migCountText(counts))}`;
  foot.querySelector("#mgExport").addEventListener("click", async () => {
    const data = await migExportFile();
    UI.toast(`書き出しました — ${escXML(migCountText(data.counts))}`, 6000);
  });
  const fileEl = body.querySelector("#mgFile");
  foot.querySelector("#mgImport").addEventListener("click", () => fileEl.click());
  fileEl.addEventListener("change", async () => {
    const f = fileEl.files && fileEl.files[0];
    if (!f) return;
    let data = null;
    try { data = JSON.parse(await f.text()); } catch (e) { alert("JSON が読めません: " + e.message); return; }
    const err = migValidate(data);
    if (err) { alert("読み込めません:\n" + err); return; }
    const c = migCounts(data);
    let replace = false;
    if (c.project && migCurrentHasWork()) {
      replace = confirm(`読み込むファイルの中身:\n${migCountText(c)}\n\nいまの図面を、読み込む図面「${c.projectName || "無題プロジェクト"}」で置き換えますか？\n` +
        "「キャンセル」なら今の図面はそのまま残し、読み込む図面は「作業中の図面」に入れます。");
    } else if (!confirm(`読み込むファイルの中身:\n${migCountText(c)}\n\n読み込みますか？ (足りないものを足し、ページを読み直します)`)) return;
    try {
      const added = await migApply(data, { replaceCurrent: replace });
      alert(`読み込みました — 自作シンボル ${added.symbols} 件 / 設計完了履歴 ${added.releases} 件 / 作業中 ${added.wips} 件 / 設定 ${added.settings} 件を足しました` +
        (added.project ? "。いまの図面を置き換えました" : added.stashed ? `。読み込んだ図面は作業中の「${added.stashed}」に入れました` : "") +
        "\n\nページを読み直します。");
      location.reload();
    } catch (e) {
      App._migrating = false;
      alert("読み込めませんでした:\n" + e.message);
    }
  });
  foot.querySelector("#mgClose").addEventListener("click", m.close);
  return m;
};
