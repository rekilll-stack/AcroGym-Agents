'use strict';

// Живая загрузка групп для Answer Bot (владелец 27.12: «советовал группы, где свободно,
// а нагруженность смотрел на наше расписание»). Источник — наше расписание jarvis-schedule:
// занятия (att = записано, slots = мест) + ручные записи из Google-таблицы. Только чтение.
// Имена и телефоны в промпт не попадают — только количество.
// Это же и ЕДИНСТВЕННЫЙ источник расписания для бота: новая группа, время или тренер в расписании
// попадают в ответы сами. Группы Кристины клиентам не советуем (владелец 27.12) — их в блоке нет.
// Проверка: node load.js --test (логика) · node load.js (живой блок)

const fs = require('fs');
const SAVE = require('path').join(__dirname, '../../data/answer-bot-schedule.json'); // последнее удачное расписание — на случай сбоя
const SRC = '/home/admin/mcp-servers/jarvis-schedule/';
const FRESH = 5 * 60e3, STALE = 2 * 3600e3, WAIT = 20e3;
const NOT_OFFERED = /kristina/i;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const addDays = (d, n) => new Date(Date.parse(d + 'T00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dow = (d) => new Date(d + 'T00:00Z').getUTCDay();
const nowDoha = () => new Date(Date.now() + 3 * 3600e3).toISOString(); // Катар UTC+3 круглый год

/** events: [{d,t,title,coach,slots,att}], manual: { 'YYYY-MM-DD': [{t,title}] }, now: ISO по Дохе */
function buildBlock(events, manual, now) {
  events = events.filter((e) => !/camp/i.test(e.title)); // лагерь пишут в отдельную вкладку таблицы, в in2 там 0 — цифра врала бы
  const today = now.slice(0, 10), hhmm = now.slice(11, 16);
  const hand = {};
  for (const [d, rows] of Object.entries(manual)) for (const r of rows) { const k = `${d}|${r.t}|${r.title}`; hand[k] = (hand[k] || 0) + 1; }
  const occ = (e) => (e.att || 0) + (hand[`${e.d}|${e.t}|${e.title}`] || 0);
  const ahead = (e) => e.d > today || (e.d === today && e.t > hhmm);
  const dated = (e) => / · \d\d\.\d\d$/.test(e.title); // разовые праздничные занятия
  const age = (e) => (e.title.match(/^\d+(?:-\d+|\+)/) || ['?'])[0];
  const coach = (s) => s.title.split(' · ')[1] || ''; // из названия: в карточке «Andrii», клиенту — Andrey
  const byTime = (a, b) => (a.d + a.t).localeCompare(b.d + b.t);

  // Еженедельные группы. ponytail: загрузка = максимум из двух последних и двух ближайших занятий —
  // вперёд in2 почти пуст, пока не внесены продления (10/10 в декабре → 0 в январе). Оценка осторожная:
  // ушедшие дети ещё пару недель «занимают» место. Точнее — считать непродлённых по абонементам.
  const groups = {};
  for (const e of [...events].sort(byTime)) if (!dated(e)) (groups[`${dow(e.d)}|${e.t}|${e.title}`] ||= []).push(e);
  const slots = [];
  for (const list of Object.values(groups)) {
    const next = list.filter(ahead).slice(0, 2);
    if (!next.length) continue;
    const used = Math.max(...[...list.filter((e) => !ahead(e)).slice(-2), ...next].map(occ));
    slots.push({ ...next[0], when: `${DAYS[dow(next[0].d)]} ${next[0].t}`, left: next[0].slots - used });
  }
  const single = events.filter((e) => dated(e) && ahead(e)).sort(byTime)
    .map((e) => ({ ...e, when: `${DAYS[dow(e.d)]} ${e.d.slice(8)}.${e.d.slice(5, 7)} ${e.t}`, left: e.slots - occ(e) }));

  // Часы работы — по всем группам (с Кристиной), перерыв больше часа показываем
  const min = (t) => t.slice(0, 2) * 60 + +t.slice(3), hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const hours = DAYS.map((name, i) => {
    const runs = [];
    for (const t of slots.filter((s) => dow(s.d) === i).map((s) => min(s.t)).sort((a, b) => a - b)) {
      const last = runs[runs.length - 1];
      if (last && t - last[1] <= 60) last[1] = Math.max(last[1], t + 50); else runs.push([t, t + 50]);
    }
    return runs.length ? `${name} ${runs.map((r) => r.map(hm).join('–')).join(' and ')}` : '';
  }).filter(Boolean).join(' · ');

  const offered = (s) => !NOT_OFFERED.test(coach(s) || s.coach || '');
  const weekly = slots.filter(offered), dates = single.filter(offered);
  const fmt = (s) => s.when + (coach(s) ? ` (${coach(s)})` : '');
  const table = (all) => [...new Set(all.map(age))].sort((a, b) => (parseInt(a, 10) || 99) - (parseInt(b, 10) || 99)).map((g) => {
    const l = all.filter((s) => age(s) === g).sort((a, b) => b.left - a.left);
    const part = (name, f, num) => { const x = l.filter(f); return x.length ? `\n  ${name}: ` + x.map((s) => fmt(s) + (num ? ` [${s.left} left]` : '')).join(' · ') : ''; };
    return `- ${g}:${part('OPEN, emptiest first', (s) => s.left > 2, true)}${part('ALMOST FULL', (s) => s.left > 0 && s.left <= 2, true)}${part('FULL — do not offer', (s) => s.left <= 0)}`;
  }).join('\n');

  return {
    text: `Weekly groups:\n${table(weekly)}` + (dates.length ? `\n\nSingle dates (holiday classes):\n${table(dates)}` : '') + `\n\nClass hours by day: ${hours}`,
    groups: weekly.map((s) => `${s.when} · ${s.title}`),
  };
}

let cache = { at: 0, text: '', groups: [] };
try { cache = JSON.parse(fs.readFileSync(SAVE, 'utf8')); } catch { /* первого сохранения ещё не было */ }
let onChange = null; // задаёт только сам бот: тесты и ручной запуск файл не пишут и изменения не «съедают»
const watchChanges = (fn) => { onChange = fn; };
let running = null;

async function fetchBlock() {
  const { call } = require(SRC + 'bridge.js');
  const { readTrialsWeek } = require(SRC + 'sheet-sync.js');
  const now = nowDoha(), today = now.slice(0, 10);
  // 35 дней назад — чтобы за каникулами (2 недели) нашлись два обычных занятия
  const [ev, tr] = await Promise.all([call('events', { dateFrom: addDays(today, -35), dateTo: addDays(today, 27) }), readTrialsWeek()]);
  const events = JSON.parse(ev);
  if (!Array.isArray(events) || !events.length) throw new Error('пустое расписание');
  const was = cache.groups;
  cache = { at: Date.now(), ...buildBlock(events, tr.days, now) };
  if (!onChange) return;
  fs.writeFileSync(SAVE, JSON.stringify(cache));
  const added = cache.groups.filter((g) => !was.includes(g)), removed = was.filter((g) => !cache.groups.includes(g));
  if (was.length && (added.length || removed.length)) onChange(added, removed);
}

/** Освежить перед ответом. Не бросает: при сбое живём на прошлых данных; старше 2 часов — только времена, без «свободно/полно». */
async function refreshLoad() {
  if (Date.now() - cache.at < FRESH) return;
  running ||= fetchBlock().finally(() => { running = null; });
  let timer;
  try { await Promise.race([running, new Promise((_, no) => { timer = setTimeout(() => no(new Error('таймаут')), WAIT); })]); }
  catch (e) { require('../../shared/logger').createLogger('answer-bot').warn({ e: e.message }, 'загрузка групп не обновилась'); }
  finally { clearTimeout(timer); }
}

const loadText = () => cache.text;
const loadFresh = () => Date.now() - cache.at < STALE;

module.exports = { refreshLoad, loadText, loadFresh, watchChanges, buildBlock };

if (require.main === module) {
  if (process.argv.includes('--test')) {
    const assert = require('assert');
    const ev = (d, t, title, att, slots = 10) => ({ d, t, title, slots, att });
    const { text: out, groups } = buildBlock([
      ev('2026-12-07', '19:10', '10-16 · Kristina', 1), ev('2027-01-04', '19:10', '10-16 · Kristina', 0), ev('2026-12-28', '18:10', '7-10 · Kristina · 28.12', 0), // Кристину не советуем
      ev('2026-12-06', '15:20', '7-10 · Leyla', 10), ev('2026-12-13', '15:20', '7-10 · Leyla', 9), ev('2027-01-10', '15:20', '7-10 · Leyla', 0), // продления не внесены → полно
      ev('2026-12-07', '16:15', '7-10 · Leyla', 3), ev('2027-01-04', '16:15', '7-10 · Leyla', 1),   // свободно 7
      ev('2026-12-08', '17:10', '7-10 · Leyla', 8), ev('2027-01-05', '17:10', '7-10 · Leyla', 0),   // почти полно
      ev('2026-12-09', '18:10', '7-10 · Leyla', 0),                                             // больше не идёт → нет в списке
      ev('2026-12-28', '09:00', 'Winter Camp 5-10', 0, 15), ev('2026-12-27', '14:20', '4-6 · Leyla · 27.12', 0), ev('2026-12-27', '18:10', '7-10 · Leyla · 27.12', 1),
    ], { '2026-12-27': [{ t: '18:10', title: '7-10 · Leyla · 27.12' }, { t: '18:10', title: '7-10 · Leyla · 27.12' }] }, '2026-12-27T15:00:00Z');
    assert(/OPEN, emptiest first: Mon 16:15 \(Leyla\) \[7 left\]\n/.test(out), out);
    assert(/ALMOST FULL: Tue 17:10 \(Leyla\) \[2 left\]/.test(out), out);
    assert(/FULL — do not offer: Sun 15:20/.test(out), out);
    assert(!/camp/i.test(out), out);
    assert(!/Wed 18:10/.test(out) && !/14:20/.test(out), out); // снятая группа и прошедшее сегодня
    assert(/Sun 27\.12 18:10 \(Leyla\) \[7 left\]/.test(out), out); // 1 в in2 + 2 вручную
    assert(!/Kristina|10-16|28\.12/.test(out) && !groups.some((g) => /Kristina/.test(g)), out);
    assert(/Class hours by day: Sun 15:20–16:10 · Mon 16:15–17:05 and 19:10–20:00 · Tue 17:10–18:00/.test(out), out); // часы зала — с её группами
    assert(groups.includes('Mon 16:15 · 7-10 · Leyla'), groups.join());
    console.log('load.js: ✅');
  } else refreshLoad().then(() => { console.log(loadText() || 'НЕТ ДАННЫХ'); process.exit(0); });
}
