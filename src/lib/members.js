import { assignmentProgress, assignmentsOf, departmentsOf } from './project.js';

/**
 * 担当者（メンバー）の一覧。
 * 工程の担当者欄は自由入力なので、そのまま拾うと表記ゆれや空欄まで並んでしまう。
 * そこで「担当者別ガント」に出す人は、ここで明示的に登録したものだけにする。
 */

export function normalizeMembers(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of list) {
    const name = typeof raw === 'string' ? raw.trim() : String(raw?.name || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

/**
 * プロジェクトの担当者欄に実際に書かれている名前を集める。
 * メンバーを登録するときの候補として出す。
 */
export function ownerCandidates(projects) {
  const seen = new Set();
  for (const project of projects) {
    for (const dept of departmentsOf(project)) {
      for (const assignment of assignmentsOf(project, dept.id)) {
        const name = (assignment.owner || '').trim();
        if (name) seen.add(name);
      }
    }
  }
  return [...seen].sort((a, b) => a.localeCompare(b, 'ja'));
}

/**
 * その人が担当している仕事を、全プロジェクトから集める。
 * 担当者欄の表記ゆれを拾いすぎないよう、前後の空白を除いた完全一致で見る。
 */
export function assignmentsOfMember(projects, member) {
  const target = member.trim();
  const rows = [];
  for (const project of projects) {
    if (project.completedAt) continue;
    for (const dept of departmentsOf(project)) {
      for (const assignment of assignmentsOf(project, dept.id)) {
        if ((assignment.owner || '').trim() !== target) continue;
        rows.push({
          key: `${project.id}:${dept.id}:${assignment.id}`,
          project,
          dept,
          assignment,
          progress: assignmentProgress(project, dept.id, assignment).value,
        });
      }
    }
  }
  // 期間が入っているものを先に、開始が早い順に並べる
  rows.sort((a, b) => {
    const as = a.assignment.start || '9999';
    const bs = b.assignment.start || '9999';
    return as.localeCompare(bs) || a.project.name.localeCompare(b.project.name, 'ja');
  });
  return rows;
}

/** 期間が重ならない仕事を同じ段にまとめる（ガントの段数を無駄に増やさない） */
export function packMemberRows(rows) {
  const dated = rows.filter((r) => r.assignment.start && r.assignment.end);
  const lanes = [];
  for (const row of dated) {
    const lane = lanes.find((l) => l[l.length - 1].assignment.end < row.assignment.start);
    if (lane) lane.push(row);
    else lanes.push([row]);
  }
  return lanes;
}
