import { useEffect, useMemo, useRef, useState } from 'react';
import { LANE_GAP, LANE_HEIGHT, ZOOM_LEVELS } from '../constants.js';
import { formatJP } from '../lib/date.js';
import { todosOfDept } from '../lib/project.js';
import { buildTimeline } from '../lib/timeline.js';
import { assignmentsOfMember, ownerCandidates, packMemberRows } from '../lib/members.js';
import TodoHoverCard from './TodoHoverCard.jsx';

const LEFT_WIDTH = 200;
const ROW_PADDING = 26;

/**
 * 担当者別のガントチャート。
 * 1行 = 1人。その人が担当している仕事を、プロジェクトをまたいで横に並べる。
 *
 * 出すのは登録した人だけにしている。担当者欄は自由入力なので、
 * そのまま全員を並べると表記ゆれや空欄まで行になってしまうため。
 */
export default function MemberGantt({
  projects,
  members,
  zoom,
  onZoom,
  onAddMember,
  onRemoveMember,
  onMoveMember,
}) {
  const [input, setInput] = useState('');
  const [focusToday, setFocusToday] = useState(0);
  // バーに乗せたときに出す、その工程の TODO
  const [hover, setHover] = useState(null);
  const scrollRef = useRef(null);

  const showTodos = (row, event) => {
    const todos = todosOfDept(row.project, row.dept.id);
    if (todos.length === 0) return;
    setHover({ project: row.project, dept: row.dept, todos, x: event.clientX, y: event.clientY });
  };

  const timeline = useMemo(() => buildTimeline(projects, zoom), [projects, zoom]);
  const candidates = useMemo(() => ownerCandidates(projects), [projects]);
  const rowsByMember = useMemo(
    () => members.map((name) => ({ name, rows: assignmentsOfMember(projects, name) })),
    [projects, members]
  );

  // 開いたときは今日が左端に来るようにする。過去の予定から始まると、
  // いま誰が何をしているのかを見るのに毎回スクロールが要るため。
  const hasRows = members.length > 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollLeft = Math.max(0, timeline.todayX - timeline.dayWidth);
  }, [hasRows, zoom, timeline.todayX, timeline.dayWidth, focusToday]);

  const submit = (event) => {
    event.preventDefault();
    const name = input.trim();
    if (!name) return;
    onAddMember(name);
    setInput('');
  };

  // まだ登録していない担当者名（ワンクリックで足せるようにする）
  const unregistered = candidates.filter((name) => !members.includes(name));

  return (
    <div className="memberview">
      <div className="toolbar">
        <div className="toolbar__group">
          <span className="toolbar__label">表示単位</span>
          <div className="segmented">
            {Object.entries(ZOOM_LEVELS).map(([key, value]) => (
              <button
                type="button"
                key={key}
                className={zoom === key ? 'is-active' : ''}
                onClick={() => onZoom(key)}
              >
                {value.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setFocusToday((n) => n + 1)}
          >
            今日へ
          </button>
        </div>

        <form className="toolbar__group memberadd" onSubmit={submit}>
          <span className="toolbar__label">担当者を追加</span>
          <input
            type="text"
            value={input}
            list="member-candidates"
            placeholder="名前を入力"
            onChange={(e) => setInput(e.target.value)}
          />
          <datalist id="member-candidates">
            {candidates.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <button type="submit" className="btn btn--primary btn--sm">
            ＋ 追加
          </button>
        </form>

        <div className="toolbar__group toolbar__group--right">
          <span className="muted">
            表示のみ（予定の入力は「進行中」タブから）　登録 {members.length} 人
          </span>
        </div>
      </div>

      {unregistered.length > 0 && (
        <div className="membersuggest">
          <span className="membersuggest__label">未登録の担当者</span>
          {unregistered.map((name) => (
            <button
              type="button"
              key={name}
              className="membersuggest__chip"
              title="この人を登録します"
              onClick={() => onAddMember(name)}
            >
              ＋ {name}
            </button>
          ))}
        </div>
      )}

      {members.length === 0 ? (
        <p className="muted memberview__empty">
          担当者が登録されていません。上の「担当者を追加」で、ガントに出したい人を登録してください。
          {candidates.length > 0 && '（工程に入力済みの名前は候補に出ます）'}
        </p>
      ) : (
        <div
          className={`gantt gantt--${zoom}`}
          style={{ '--left-w': `${LEFT_WIDTH}px`, '--day-w': `${timeline.dayWidth}px` }}
        >
          <div className="gantt__scroll" ref={scrollRef} onScroll={() => setHover(null)}>
            <div className="gantt__inner" style={{ width: LEFT_WIDTH + timeline.width }}>
              <div className="gantt__head">
                <div className="gantt__head-left">
                  <span>担当者</span>
                  <span className="gantt__hint">1行 = 1人・表示のみ</span>
                </div>
                <div className="gantt__head-track" style={{ width: timeline.width }}>
                  <div className="scale scale--months">
                    {timeline.months.map((m) => (
                      <div
                        className="scale__cell"
                        key={m.key}
                        style={{ left: m.left, width: m.width }}
                      >
                        {m.label}
                      </div>
                    ))}
                  </div>
                  <div className="scale scale--ticks">
                    {timeline.ticks.map((t) => (
                      <div
                        className={`scale__cell ${t.weekend ? 'is-weekend' : ''} ${
                          t.isToday ? 'is-today' : ''
                        }`}
                        key={t.key}
                        style={{ left: t.left, width: t.width }}
                      >
                        {t.label}
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="gantt__rows">
                {rowsByMember.map(({ name, rows }, index) => {
                  const lanes = packMemberRows(rows);
                  const laneCount = Math.max(1, lanes.length);
                  const undated = rows.length - lanes.flat().length;
                  return (
                    <div
                      className="mrow"
                      key={name}
                      style={{ minHeight: ROW_PADDING + laneCount * (LANE_HEIGHT + LANE_GAP) }}
                    >
                      <div className="mrow__left">
                        <div className="mrow__head">
                          <span className="mrow__name">{name}</span>
                          <span className="mrow__tools">
                            <button
                              type="button"
                              className="iconbtn"
                              title="1つ上へ"
                              disabled={index === 0}
                              onClick={() => onMoveMember(name, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="iconbtn"
                              title="1つ下へ"
                              disabled={index === members.length - 1}
                              onClick={() => onMoveMember(name, 1)}
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="iconbtn iconbtn--danger"
                              title="一覧から外す"
                              onClick={() => onRemoveMember(name)}
                            >
                              ×
                            </button>
                          </span>
                        </div>
                        <span className="mrow__count">
                          {rows.length === 0 ? '担当なし' : `${rows.length} 件`}
                          {undated > 0 && <span className="mrow__undated">　日付未入力 {undated}</span>}
                        </span>
                      </div>

                      <div className="grow__track" style={{ width: timeline.width }}>
                        <div className="lanes">
                          {lanes.map((lane, laneIndex) => (
                            <div className="lane" key={laneIndex} style={{ height: LANE_HEIGHT }}>
                              {lane.map((row) => {
                                const bar = timeline.barFor(
                                  row.assignment.start,
                                  row.assignment.end
                                );
                                if (!bar) return null;
                                return (
                                  <div
                                    className={`bar bar--member ${
                                      todosOfDept(row.project, row.dept.id).length > 0
                                        ? 'has-todo'
                                        : ''
                                    }`}
                                    key={row.key}
                                    style={{
                                      left: bar.left,
                                      width: bar.width,
                                      height: LANE_HEIGHT,
                                      '--dept-color': row.dept.color,
                                    }}
                                    title={`${row.project.name}\n${row.dept.label}\n${formatJP(
                                      row.assignment.start
                                    )} 〜 ${formatJP(row.assignment.end)}\n進捗 ${row.progress}%`}
                                    onMouseEnter={(e) => showTodos(row, e)}
                                    onMouseMove={(e) => showTodos(row, e)}
                                    onMouseLeave={() => setHover(null)}
                                  >
                                    <span
                                      className="bar__fill"
                                      style={{ width: `${row.progress}%` }}
                                    />
                                    <span className="bar__text">
                                      {row.project.name}
                                      <span className="bar__dept">{row.dept.label}</span>
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}

                <div
                  className="today-line"
                  style={{ left: `calc(var(--left-w) + ${timeline.todayX}px)` }}
                  title="今日"
                >
                  <span className="today-line__flag">今日</span>
                </div>
              </div>
            </div>
          </div>

          {hover && (
            <TodoHoverCard
              project={hover.project}
              dept={hover.dept}
              todos={hover.todos}
              x={hover.x}
              y={hover.y}
            />
          )}
        </div>
      )}
    </div>
  );
}
