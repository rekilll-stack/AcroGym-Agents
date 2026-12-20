#!/usr/bin/env node
/* Теннис UDST Sport (Planyo, udstsport.udst.edu.qa): 2 часа подряд в будни Катара (вс–чт) между 18 и 22.
 * Правила владельца (15.10.2026): нужно 2 часа; за раз сайт даёт 1 час; одинокий час не берём (21:00 в одиночку — поздно).
 * Слот открывается ровно за 7×24 ч до начала → крон вс–чт в 17:59/18:59/19:59/20:59, каждый запуск ждёт HH:00:00
 * и берёт только что открывшийся час: пары 18–20, 19–21, 20–22. Платит владелец сам: ссылку на оплату шлём в Джарвис.
 * Если UDC (agents/tennis/index.js) уже подтвердил корт на этот день — UDST не трогаем (без двух кортов в один вечер).
 *   node agents/tennis/udst.js --run [--now] | --book ГГГГ-ММ-ДД [--dry] (разовая, для want.js) | --sync (оплаченные игры → календарь rekilll) | --check [ГГГГ-ММ-ДД] | --selftest
 */
const fs = require('fs');
const ROOT = __dirname + '/../..', STATE = ROOT + '/data/udst.json', SESSION = ROOT + '/.secrets/udst-state.json', FAILS = ROOT + '/data/udst-sync-fails', OPEN = ROOT + '/data/udst-open-notified';
const PW = '/home/admin/acrogym-design-system/.ds-sync/node_modules/playwright';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const W = require('./week.js'); /* правила недели (15.10): не больше 2 вечеров, лучшие вс/пн/ср, Pearl важнее */
/* 15.11: неоплаченная бронь UDST сгорает примерно через ЧАС: 18:00 → в 19:02 шаг оплаты «has timed out and is no longer valid», хотя статус брони по-прежнему «Not completed».
   23.11 владелец: «бронь 2 часа держится» — проверил 30.11 19:00 (создана 19:00:27): в 21:12 статус «Not completed» и кнопка оплаты есть,
   но шаг оплаты: «Your unfinished reservation … has timed out and is no longer valid. Please create another one». Статус и кнопка врут — верить только шагу оплаты */
const HOLD = 50 * 60e3; /* первые 50 мин шаг оплаты не трогаем: владелец может как раз платить */
const PAY_NOW = 'Это ЗАЯВКА, а не бронь: корт твой только после оплаты. Оплати сразу по ссылке — неоплаченную заявку UDST гасит, как только час нужен другим (бывало за 20–40 мин).'; /* 09.12 владелец: «написало, что корт взят», а без оплаты корта нет — R20703486 сгорела за <40 мин */
const VOUCH = ROOT + '/.secrets/udst-vouchers.json', VPAID = 'оплачено ваучером', CPAID = 'оплачено картой', paid = (x) => /^оплачено/.test(String(x));
const payNote = (d, hs) => (hs.every((h) => paid(d.pay[h])) ? 'Оплачено — платить не надо:' : PAY_NOW + ' Оплата картой по каждому часу:'); /* 19.11: часть часов может быть с ваучером */
const LAST_START = 19; /* 25.10 владелец: играем 19–21 — пара заканчивается не позже 21:00; 20–21 одним часом не берём (как раньше 21–22) */

const log = (...a) => console.log(new Date().toISOString(), '[udst]', ...a);
const doha = (ms = Date.now()) => new Date(ms + 3 * 3600e3); /* Доха UTC+3 без летнего времени */
const iso = (d) => d.toISOString().slice(0, 10);
const plus = (day, n) => iso(new Date(Date.parse(day + 'T00:00:00Z') + n * 864e5));
const dow = (day) => new Date(day + 'T00:00:00Z').getUTCDay();
const planyoDate = (day) => { const d = new Date(day + 'T00:00:00Z'); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`; };
const url = (day, h) => { const d = encodeURIComponent(planyoDate(day)); return `https://udstsport.udst.edu.qa/booking?calendar=56012&custom-language=EN&mode=reserve&one_date=${d}&planyo_lang=en&prefill=true&prop_res_activity=Tennis&prop_res_client=Public&resource_id=244950&start_date=${d}&start_time=${h}`; };
const load = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };

/** какой час брать в запуск h (час только что открылся); got — взятые часы дня. null — ничего */
const FALLBACK = LAST_START + 1; /* 26.10 владелец «Да»: не взялось 19:00 — запасная пара 20–22 */
const pick = (got, h, last = FALLBACK) => (got.includes(h - 1) || h <= LAST_START || (!got.length && h === last) ? h : null);
/** корт соседнего взятого часа — второй час только на нём (01.11) */
const side = (d, h) => d.court?.[h - 1] || d.court?.[h + 1];
/** пара собрана? */
const paired = (got) => got.some((x) => got.includes(x + 1));
/** есть ли шанс собрать пару в следующих запусках (после часа h) */
const hope = (got, h, last = FALLBACK) => (got.includes(h) && h <= last) || (!got.length && h + 1 <= last); /* пара ещё возможна: взят час h и он не позже последнего старта, или ничего не взято и следующий час — допустимый старт */

function notify(title, body) { /* как в index.js: таблица notif почтового секретаря → алерты моста → пуш в Джарвис */
  if (TEST) return log('PUSH (самопроверка — не отправлен)', title);
  try {
    const db = new (require('better-sqlite3'))(ROOT + '/data/mail.db');
    db.prepare('INSERT OR REPLACE INTO notif(id,title,body,at) VALUES(?,?,?,?)').run('udst-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), title, body, new Date().toISOString());
    db.close();
  } catch (e) { log('notif ERR', e.message); }
  log('PUSH', title, '|', body);
  if (/reservation_details/.test(body)) { /* 09.12 владелец: «пока на почту ссылки не приходят — кидай в бота» — пуши со ссылкой на оплату дублируем в @AcroGym_Owner_bot */
    const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
    require(ROOT + '/shared/telegram.js').sendToOwner(`<b>${esc(title)}</b>\n${esc(body)}`, { parse_mode: 'HTML', disable_web_page_preview: true }).catch((e) => log('tg ERR', e.message));
  }
}

async function login(p) {
  const env = Object.fromEntries(fs.readFileSync(ROOT + '/.secrets/udst.env', 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  await p.fill('input[name=user_login]:visible', env.UDST_USER); await p.fill('input[name=password]:visible', env.UDST_PASS);
  await Promise.all([p.waitForLoadState('networkidle').catch(() => {}), p.click('text=LOGIN >> visible=true')]);
  log('перелогин');
}
/** открыть форму брони на день/час; вернуть {ok, why} — ok: час свободен и цена показана */
async function form(p, day, h, retry = true) {
  const gone = await p.goto(url(day, h), { waitUntil: 'domcontentloaded', timeout: 60000 }).then(() => null, (e) => e); /* 24.11: в 17:59 сайт UDST не ответил (ERR_TIMED_OUT) — тот же один повтор, что и для пустой формы */
  if (gone) { if (retry) { log('сайт UDST не открылся (' + gone.message.split('\n')[0].slice(0, 80) + ') — пробую ещё раз'); return form(p, day, h, false); } throw new Error('сайт UDST не отвечает (дважды): ' + gone.message.split('\n')[0].slice(0, 120)); }
  const shown = await p.waitForSelector('input[name=submit_button]:visible, input[name=user_login]:visible', { timeout: 30000 }).then(() => true, () => false); /* :visible — иначе берётся скрытый логин из модалки и ждём до таймаута */
  if (!shown) {
    const body = await p.innerText('body').catch(() => '');
    if (/account used by this site has expired/i.test(body)) throw new Error('UDST закрыл онлайн-бронь: на сайте «the account used by this site has expired» (у UDST истекла подписка на систему брони) — брони сейчас не принимаются ни у кого, это не сбой агента'); /* 18.11: так выглядели «агент упал» в 17:59 и 18:59 */
    const seen = 'страница ' + p.url().split('?')[0] + ' · на ней: ' + (body.replace(/\s+/g, ' ').trim().slice(0, 300) || '(пусто)'); /* без query — там сессия Planyo */
    if (retry) { log('форма не появилась за 30 с — перезагружаю один раз;', seen); return form(p, day, h, false); } /* 23.11: в 17:59 агент упал на разовом подвисании сайта, а в 18:30 всё работало — один повтор вместо падения */
    throw new Error('форма брони UDST не открылась и после перезагрузки; ' + seen);
  }
  if (await p.$('input[name=user_login]:visible')) { await login(p); await p.goto(url(day, h), { waitUntil: 'domcontentloaded', timeout: 60000 }); await p.waitForSelector('input[name=submit_button]', { timeout: 30000 }); }
  await p.waitForTimeout(1500); /* Planyo досчитывает цену скриптом */
  return p.evaluate((h) => {
    const sel = document.querySelector('select[name=start_time]'), o = sel && [...sel.options].find((x) => +x.value === h);
    const t = document.body.innerText, i = t.indexOf('Your rate'), rate = i < 0 ? '' : t.slice(i, i + 100).replace(/\s+/g, ' ');
    const opts = sel ? [...sel.options] : [];
    return { ok: !!o && !/\[X\]/.test(o.text) && /QAR/.test(rate), why: (o ? o.text.trim() : 'нет часа в списке') + ' | ' + (rate || 'цены нет'),
      opts: opts.map((x) => x.text.trim()), taken: opts.filter((x) => /\[X\]/.test(x.text)).map((x) => +x.value) }; /* [X] видно заранее, ещё до открытия окна */
  }, h);
}
/** 01.11 владелец: 2 часа — на ОДНОМ корте, в приоритете Court # 1. Поле Unit («---») агент не трогал — UDST сам дал 20:00 и 21:00 на разных кортах.
    court — корт соседнего взятого часа (тогда только он), иначе Court # 1, занят — Court # 2. Список кортов UDST подгружает ~1 с после выбора часа */
async function unit(p, h, court, stop) { /* stop() — гонка уже решена: не ждём список кортов зря */
  const S = 'select[name=assignment1]', opts = () => p.$$eval(S + ' option', (xs) => xs.map((x) => x.value)).catch(() => []);
  if (!(await opts()).some((v) => /^Court/.test(v))) await p.selectOption('select[name=start_time]', String(h)); /* форма открыта до окна брони — перезапросить корты */
  for (let i = 0; i < 24; i++) {
    const quit = stop && stop(); if (quit) throw new Error(quit);
    const o = await opts(), c = court ? (o.includes(court) ? court : null) : ['Court # 1', 'Court # 2'].find((v) => o.includes(v));
    if (c) { await p.selectOption(S, c); return c; }
    if (court && o.some((v) => /^Court/.test(v))) throw new Error(`UDST отказал: ${court} на ${h}:00 занят, свободен только другой корт`);
    if (i % 8 === 7) await p.selectOption('select[name=start_time]', String(h)); /* запрос ушёл до открытия окна и вернул «---» — повторить */
    await p.waitForTimeout(i < 4 ? 40 : 250);
  }
  throw new Error('UDST отказал: список кортов (Unit) не загрузился');
}
/* 20.12 владелец: «не со 100 % шансом берут корты, оптимизируй». Замер: после клика агент ждал networkidle, а запрос Google Analytics на странице UDST висит 10–30 с —
   отказ узнавали через 7–15 с (сам UDST отвечает за ~0,9 с), второй корт за это время уходил. Аналитику режем, ответ брони читаем прямо из запроса */
const quiet = (ctx) => ctx.route(/google-analytics|googletagmanager|doubleclick/, (r) => r.abort()).then(() => ctx);
const isMake = (q) => /ulap\.php/.test(q.url()) && /mode=make_reservation/.test(q.postData() || '');
const REFUSE = /no single unit[^.]*|not available[^.]*|too soon[^.]*|already (booked|reserved)[^.]*/i;
const TAKEN = /not available|no single unit|already (booked|reserved)/i, refs = (s) => (String(s).match(new RegExp(REFUSE.source, 'gi')) || []).join(' | '); /* отказ «корт на это время занят» */
/* замер 20.12 (6 одновременных запросов брони с разных соединений, дата ≥9 дней): три ответа пришли через ~0,85 с, ещё три — через ~1,45 с. UDST обрабатывает запросы к системе брони
   по 3 разом (цена, список кортов и бронь — одна очередь; статика идёт мимо). 12–15 запросов в одну секунду сами вставали в очередь на 2–3,5 с и задерживали друг друга */
const LANES = 3, GAP = 250; /* GAP — не чаще одного запроса в 0,25 с (3 «полосы» при ответе за 0,75–1 с дают как раз запрос в ~0,3 с) */
let TEST = false; /* самопроверка: настоящие ваучеры не трогаем */
const tick = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
/** корты, которые UDST отдаёт на час (ответ fetch_units). Блокировки самого UDST видны в нём ещё ДО открытия окна брони — так отличаем «закрыто заранее» от проигранной гонки. null — ответа нет */
async function units(p, h) {
  const w = p.waitForResponse((r) => { const q = r.request().postData() || ''; return /ulap\.php/.test(r.url()) && /mode=fetch_units/.test(q) && new URLSearchParams(q).get('start_time') === String(h); }, { timeout: 6000 }).catch(() => null);
  await p.selectOption('select[name=start_time]', String(h)).catch(() => {});
  const r = await w, j = r && await r.json().catch(() => null);
  return Array.isArray(j) ? j.filter((v) => /^Court/.test(v)) : null;
}
/* 20.12: момент отправки первой тройки отсчитывает САМА СТРАНИЦА. Замер (scratchpad udst-lat.js, 21 запрос на способ): когда придержанный запрос выпускает node командой браузеру,
   он уходит в сеть с опозданием >30 мс в 48 % случаев и >100 мс в 24 % (сервер подвисает, а на пути три процесса: node → браузер → сетевой процесс); в учебных гонках 2 из 8 раз вся тройка
   опоздала на 0,3–0,5 с. Таймер внутри страницы и запрос без перехвата: >30 мс — 24 %, >100 мс — 5 %. ARM оборачивает XMLHttpRequest.send (Planyo шлёт бронь через jQuery.ajax): запрос брони
   с нужным кортом уходит ровно в at; корт в запросе не тот — исключение (jQuery завершает запрос ошибкой, как при обрыве), жмём заново. Выполняются в браузере */
const ARM = (g) => {
  if (!window.__udstSend) { const orig = window.__udstSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) { const G = window.__udstGate;
      if (!G || G.state !== 'armed' || typeof body !== 'string' || !/(^|&)mode=make_reservation(&|$)/.test(body)) return orig.apply(this, arguments);
      const a = new URLSearchParams(body).get('assignment1');
      if (a !== G.court) { G.state = 'reset:' + a; throw new Error('udst: в запросе не тот корт'); }
      G.state = 'waiting'; const xhr = this;
      xhr.addEventListener('loadend', () => { G.done = { status: xhr.status, text: String(xhr.responseText || '').slice(0, 20000) }; }); /* ответ остаётся и в странице — страховка, если Playwright его не покажет */
      setTimeout(() => { if (G.state !== 'waiting') return; while (Date.now() < G.at); try { orig.call(xhr, body); G.state = 'sent'; } catch (e) { G.state = 'err:' + e.message; } }, Math.max(0, G.at - Date.now() - 25)); }; }
  window.__udstGate = { court: g.court, at: g.at, state: 'armed' };
};
const PEEK = () => { const g = window.__udstGate || {}; return { state: g.state, done: g.done || null }; };
const DISARM = () => { const g = window.__udstGate; if (g && (g.state === 'armed' || g.state === 'waiting')) g.state = 'off'; }; /* невыстреливший взвод не должен ни перехватить следующий клик, ни отправить запрос позже сам */
/** забронировать час на корте (unit); вернуть {res, pay, step, court}.
    gate — обещание «можно отправлять» (гонка): жмём «Book» заранее, запрос брони ловим перехватом и выпускаем ровно в нужный момент (false — не отправлять вовсе) */
async function book(p, day, h, court, R, gate) { /* R — общее состояние гонки агентов (race): кто-то уже взял — не жмём */
  const off = () => R && (R.full || (R.until && Date.now() > R.until)); /* час уже занят или время гонки вышло — лишних запросов UDST не шлём */
  const taken = () => R && (R.won || R.res || R.maybe), quit = () => (taken() ? 'уже взял агент ' + (R.won ? R.won.agent : '') : off() ? 'гонка окончена — не жму' : '');
  court = await unit(p, h, court, quit);
  /* 19.11 владелец: «при бронировании используй ваучеры». 1 ваучер = 1 час (цена 100 → 0, проверено fetch_price). Поле есть только в форме брони —
     к уже созданной брони ваучер не применить. Коды — в .secrets, в пуши и лог не пишем */
  const vs = TEST ? [] : load(VOUCH, []), v = vs.find((x) => !x.used && x.day === day) || vs.find((x) => !x.used && !x.day) /* 20.11: ваучер с day — только на свой день; 16.12 владелец «ваучеры же есть»: ваучеры без day тратим на любую бронь раньше карты */, vsave = () => day < '2090' && fs.writeFileSync(VOUCH, JSON.stringify(vs, null, 1)); /* 16.12: selftest (2099) не тратит настоящие ваучеры */
  if (v) await p.fill('#rental_prop_voucher', v.code).catch(() => {});
  const before = await p.innerText("body").catch(() => '');
  /* 24.11 владелец «мне нужен только один»: 21:00 на 01.12 взяли дважды (R20637755 + R20637758) — агент после отказа нажал снова, пока агент 1 уже держал номер брони.
     20.12: вторая бронь получалась и тогда, когда выбор корта слетал и запрос уходил с «Unassigned» — UDST сам давал любой свободный корт (в логе 17.12 у части агентов «no single unit…»
     вместо «not available…»), а в календарь шёл корт, который агент только собирался выбрать. Теперь каждый запрос брони проходит через перехват (held): корт в запросе сверяется,
     а в гонке запрос не уходит, если бронь уже есть или почти наверняка есть (R.res / R.maybe), корт признан занятым (R.lost) или гонка кончилась */
  if (quit()) throw new Error(quit());
  let text = '', res = '?', sent = 0, key = 0, inp = false; /* key — наша запись в R.fly; inp — запрос ушёл по таймеру страницы */
  const fail = (m, x) => Object.assign(new Error(m), { sent, ...x }), unfly = () => { const k = R && R.fly ? R.fly.indexOf(key) : -1; if (k >= 0) R.fly.splice(k, 1); };
  const badV = () => { if (R && (R.won || (R.vbad = (R.vbad || 0) + 1) < 3)) throw fail('UDST не принял ваучер — возможно, его только что применил другой агент'); /* в гонке ваучер мог уйти соседу: «не принят» — только после 3 отказов */
    v.used = 'не принят ' + new Date().toISOString(); vsave(); throw fail('UDST не принял ваучер — следующая попытка без него'); };
  /** один клик «Book». Запрос брони ловим перехватом: сверяем корт, ждём своего момента (gate — гонка жмёт заранее и выпускает запрос ровно вовремя), отправляем.
      Вернуть ответ UDST | строку — почему запрос не отправлен | null — ответа нет 20 с */
  const shot = async () => {
    let caught = false, fin = false, cut; const stop = new Promise((ok) => { cut = ok; });
    const G = gate && gate.at && Date.now() < gate.at - 400 ? gate : null; /* первая тройка: момент отправки отсчитает страница (ARM); не успеваем взвести — по-старому, перехватом */
    const held = async (route) => {
      const q = route.request(); if (!isMake(q)) return route.fallback(); /* цена и список кортов — дальше по цепочке: в гонке их на время глушит race */
      caught = true; const a = new URLSearchParams(q.postData() || '').get('assignment1');
      if (a !== court) { cut(`корт в запросе сбросился (${a})`); return route.abort(); } /* Planyo перерисовывает список кортов после fetch_units — выбор слетает в «Unassigned» */
      const ok = gate ? await (gate.wait || gate) : true; if (!ok) { cut('не понадобился'); return route.abort(); } /* gate: false — не отправлять; 'now' — ровно сейчас (первая тройка по расписанию); true — как освободится место */
      /* в пути уже 3 наших запроса — четвёртый только встал бы в очередь UDST: ждём, пока на один ответят. И не чаще раза в GAP: после заминки ответы приходят пачкой,
         без разноса следующие запросы ушли бы одновременно, а потом секунду-две UDST не проверял бы ни одного (учебная гонка 20.12) */
      while (R && ((R.fly || []).length >= LANES || (ok !== 'now' && R.lastTo === court && Date.now() - (R.last || 0) < GAP)) && !taken() && !off()) await tick(4); /* первый запрос на другой корт разнос не ждёт */
      if (taken()) { cut('уже взял агент ' + (R.won ? R.won.agent : '')); return route.abort(); }
      if (R && R.lost && R.lost[court]) { cut(`корт потерян (${court})`); return route.abort(); }
      if (off()) { cut('гонка окончена — не жму'); return route.abort(); }
      sent = key = Date.now(); if (R) { (R.fly ||= []).push(key); R.last = sent; R.lastTo = court; } /* R.fly — наши запросы, на которые UDST ещё не ответил */
      return route.continue();
    };
    const hold = (route) => held(route).catch((e) => cut('перехват запроса: ' + e.message.split('\n')[0].slice(0, 60))); /* страница могла закрыться, пока запрос ждал, — не роняем весь прогон */
    /* взвод в странице: перехват с этой страницы снят (иначе каждый запрос делает круг через node), запрос считается «в пути» уже сейчас — соседи учитывают его в R.fly заранее */
    /* Перехват возвращаем на страницу, только когда node увидел сам запрос брони (seen). Учебная гонка 20.12: вернули по таймеру, node в этот момент подвис, событие «запрос ушёл» дошло до
       Playwright уже при включённом перехвате — он стал ждать для него паузу, которой не будет, и ответ на запрос так и не показал: отказ узнали через 20 с по тексту страницы */
    let seenOk; const seen = new Promise((ok) => { seenOk = ok; }), onReq = (q) => { try { if (isMake(q)) seenOk(); } catch (_) {} };
    const inpage = async () => { let st = {};
      for (let k = 0; !fin && k < 50 && !(st.state && st.state !== 'armed'); k++) { if (k) await tick(100); st = await p.evaluate(PEEK).catch(() => ({})) || {}; } /* страница отдаёт запрос через 0,1–0,4 с после клика */
      if (fin) return null;
      if (!st.state || st.state === 'armed') return 'форма брони не отправила запрос';
      if (/^reset:/.test(st.state)) return `корт в запросе сбросился (${st.state.slice(6)})`;
      caught = true; seen.then(() => G.on()); /* запрос уйдёт сам; после него на запросы страницы (корты, цена) снова отвечаем сами */
      await tick(G.at + 900 - Date.now());
      for (let k = 0; !fin; k++) { /* страховка: ответ есть в самой странице, а Playwright его не показал — берём оттуда */
        st = await p.evaluate(PEEK).catch(() => ({})) || {}; if (fin) return null;
        if (st.done) { await tick(400); if (fin) return null; const d = st.done; log('ответ брони взят из страницы — Playwright его не показал'); return { status: () => d.status, request: () => ({}), json: async () => JSON.parse(d.text), text: async () => d.text }; }
        if (k >= 6 && st.state && st.state !== 'sent') return `запрос брони не ушёл из страницы (${st.state})`; /* состояние неизвестно (страница ушла на другую) — не «не ушёл»: ждём ответ до 20 с, как при любой возможной брони */
        if (Date.now() - G.at > 20000) return null;
        await tick(250); }
      return null; };
    if (G) { try { await G.off(); await p.evaluate(ARM, { court, at: G.at }); } catch (e) { Promise.resolve(G.on()).catch(() => {}); throw e; } p.on('request', onReq); inp = true; sent = key = G.at; if (R) { (R.fly ||= []).push(key); R.last = sent; R.lastTo = court; } } else { inp = false; await p.route(/ulap\.php/, hold); }
    try {
      const answer = p.waitForResponse((r) => isMake(r.request()), { timeout: 0 }).catch(() => null);
      await p.click('input[name=submit_button]');
      const late = G ? inpage() : (async () => { for (let k = 0; !fin; k++) { await tick(250); if (!caught && k > 20) return 'форма брони не отправила запрос'; if (sent && Date.now() - sent > 20000) return null; } })();
      const out = await Promise.race([answer, stop, late]);
      if (G && typeof out === 'string') { unfly(); sent = key = 0; } /* взведённый запрос не ушёл — он не «в пути» */
      return out;
    } finally { fin = true; if (G) { p.off('request', onReq); p.evaluate(DISARM).catch(() => {}); Promise.resolve(G.on()).catch(() => {}); } else await Promise.resolve(p.unroute(/ulap\.php/, hold)).catch(() => {}); }
  };
  let got, j, code, msg, net, mb = false;
  try { /* до конца блока запрос считается «в пути» (R.fly): сосед отправит свой, только когда ответ на этот уже разобран и корт, если он занят, помечен */
  for (let k = 0; ; k++) { /* выбор корта слетел — выбрать заново и нажать ещё раз (раньше такой запрос уходил без корта) */
    got = await shot();
    if (typeof got !== 'string' || !/сбросился/.test(got) || k >= 3) break;
    log(got, '— выбираю корт заново и жму ещё раз');
    court = await unit(p, h, court, quit);
  }
  if (typeof got === 'string') throw fail(got);
  if (R && got) R.heard = (R.heard || 0) + 1;
  if (R && !got) { R.maybe = (R.maybe || 0) + 1; mb = true; } /* ответа нет 20 с: бронь могла создаться (ответ об успехе UDST отдаёт дольше отказа) — в гонке больше никто ничего не отправляет */
  const http = got && typeof got.status === 'function' ? got.status() : 200;
  const tm = got && got.request().timing ? got.request().timing() : null; let lateBy = null;
  if (inp && sent && tm && tm.startTime > 0) { lateBy = Math.round(tm.startTime - sent); sent = Math.round(tm.startTime); } /* по таймеру страницы: sent был планом, startTime — когда страница на самом деле отдала запрос */
  net = { late: lateBy, ms: sent ? Date.now() - sent : 0, conn: !!(tm && tm.connectStart >= 0), wire: tm && sent && tm.requestStart >= 0 ? Math.round(tm.startTime + tm.requestStart - sent) : null }; /* conn — пришлось открывать новое соединение (+0,3 с); wire — через сколько мс после нашей отметки запрос реально ушёл в сеть */
  j = got && await got.json().catch(() => null); net.read = sent ? Date.now() - sent - net.ms : 0; code = j && j.response_code; msg = String((j && j.response_message) || '').replace(/<script[\s\S]*/i, '').trim();
  if (got && (http < 200 || http > 299)) throw fail('UDST отказал: HTTP ' + http, net); /* сайт не принял сам запрос (перегрузка в момент открытия, слетевшая сессия) — раньше такой ответ через 20 с превращался в бронь-фантом «R?» */
  const refused = REFUSE.test(msg) || (code != null && String(code) !== '0'); /* любой код, кроме 0, — отказ (18.12: незнакомый отказ считался бронью «R?» — фантом) */
  const jid = !refused && j && (JSON.stringify(j).match(/reservation[_ ]?id\D{0,12}(\d{8})/i) || [])[1];
  if (jid) res = jid;
  if (v && /voucher code is invalid|can no longer be used|was already used/i.test(msg)) badV();
  if (refused) { if (R && TAKEN.test(msg)) { (R.lost ||= {})[court] = true; /* корт занят: с этой секунды никто из агентов не шлёт на него запросы */
      /* lostAt — граница для settle в гонке: корт мог взять только наш запрос, ушедший не позже неё. Обычно это «отправка отказанного + 0,35 с» (UDST проверяет запросы почти в порядке отправки);
         если же ответ шёл необычно долго (>1,7 с) — запрос мог застрять и быть проверен позже соседей: тогда «всё, что ушло раньше чем за 0,3 с до ответа» */
      (R.lostAt ||= {})[court] = Math.min(R.lostAt[court] ?? Infinity, net.ms > 1700 ? sent + net.ms - 300 : sent + Math.max(0, net.wire || 0) + 350); } /* 20.12 ревью: + задержка выхода в сеть — иначе наш запрос, отмеченный позже, но проверенный UDST раньше, settle не ждал */
    throw fail('UDST отказал: ' + ((msg.match(REFUSE) || [msg])[0].slice(0, 90) || 'код ' + code), net); } /* отказ известен сразу из ответа на НАШ запрос (~0,8 с), а не через 2–8 с опроса страницы */
  if (j) log('ответ брони:', 'code', code, '| ключи', Object.keys(j).join(','), j.data && typeof j.data === 'object' ? '| data: ' + Object.keys(j.data).join(',') : '', '|', msg.replace(/[0-9a-f]{16,}/gi, '…').replace(/\s+/g, ' ').slice(0, 120)); /* форма удачного ответа — для следующих правок; хвосты сессии режем */
  else if (got) log('ответ брони не JSON: HTTP', http, '|', String(await got.text().catch(() => '')).replace(/[0-9a-f]{16,}/gi, '…').replace(/\s+/g, ' ').slice(0, 160));
  if (R && got) { R.maybe = (R.maybe || 0) + 1; mb = true; } /* ответ без отказа — бронь наша (или почти наверняка): с этого момента ни один агент ничего не отправляет */
  if (R && res !== '?') R.res ||= res;
  } finally { unfly(); }
  /* 22.10: номер брони («Your reservation ID is R2047…») появляется не сразу. Раньше за 4 с его не было → «не прошёл» →
     повторный клик создавал ВТОРУЮ бронь (29.10 21:00). Ждём номер до 20 с; отказ — только по явной ошибке UDST, иначе бронь считаем созданной.
     20.12: номер уже пришёл в ответе — ждём страницу подтверждения до 8 с (на ней кнопка оплаты). Отказ по тексту страницы читаем, только если ответа на запрос не было вовсе:
     после повтора без перезагрузки на странице ещё висит текст ПРОШЛОГО отказа */
  for (let i = 0, shown = false; i < (res === '?' ? 40 : 16) && !shown; i++) {
    await p.waitForTimeout(500); text = await p.innerText("body").catch(() => '');
    const id = (text.match(/reservation ID is R?(\d{8})/i) || p.url().match(/reservation_id=(\d{8})/) || [])[1];
    if (id) { shown = true; if (res === '?') res = id; if (R) R.res ||= res; }
    if (res !== '?' || j) continue;
    /* 25.10: в 19:00 через 2 с после клика читался ещё СТАРЫЙ текст формы с ошибкой «no single unit» → «первый клик не прошёл», а бронь
       создалась (письмо UDST «not confirmed»), номер потерян, час 19–20 слетел без оплаты. Отказ — только если страница уже обновилась после клика или прошло ≥6 с */
    /* 20.12: сюда доходим, только если ответа на запрос нет вовсе или он не JSON. Отказ — лишь по тексту, ИЗМЕНИВШЕМУСЯ после клика: при повторе без перезагрузки на странице висит отказ
       прошлой попытки, и по нему молчащий запрос (а это первый кандидат в победители) раньше через 6 с объявлялся отказом — самопроверка гонки нашла так «бронь есть, а агент о ней не знает» */
    if (v && text !== before && /voucher code is invalid|can no longer be used|was already used/i.test(text)) badV();
    if (text !== before && REFUSE.test(text) && refs(text) !== refs(before)) { /* 20.12 ревью: изменился не просто текст страницы, а сами фразы отказа — иначе висящий отказ прошлой попытки принимался за новый */ if (mb) R.maybe--; throw fail('UDST отказал: ' + text.match(REFUSE)[0].slice(0, 90)); } /* 30.11: раньше в лог шёл адрес и начало страницы — причина (рано / занято) терялась */
  }
  const RS = (fs.readFileSync(STATE, 'utf8').match(/user_id=\d+&ppp_rs=[0-9a-f]+/) || [])[0];
  const step = res !== '?' && RS ? `https://udstsport.udst.edu.qa/booking?calendar=56012&custom-language=EN&mode=reservation_details&reservation_id=${res}&${RS}` : p.url();
  if (res === '?') notify('🎾 UDST: проверь бронь', `${day} ${h}:00${court ? ', ' + court : ''} — бронь, скорее всего, создана, но номер не виден. Открой My Reservations на сайте UDST.`);
  if (v) { v.used = { res, day, h, at: new Date().toISOString() }; vsave(); } /* res '?' — тоже считаем потраченным: лучше не применить ваучер, чем сорвать бронь отказом */
  const btn = !v && await p.$('text=/Make online payment/i >> visible=true').catch(() => null); /* 20.12 ревью: номер брони уже есть — сбой на странице (она как раз уходит на подтверждение) не должен превращать бронь в «не дали»: оплата идёт по номеру */
  let pay = v ? VPAID + ' …' + v.code.slice(-3) : step;
  if (btn) try { await Promise.all([p.waitForLoadState('load').catch(() => {}), btn.click({ timeout: 10000 })]); await p.waitForTimeout(5000); if (new URL(p.url()).search) pay = p.url(); } catch (e) { log('шаг оплаты не открылся (бронь есть, оплата по номеру):', String(e.message).split('\n')[0].slice(0, 100)); } /* FalconPay открывается POST-формой: голый URL без параметров пустой → шлём ссылку на бронь с кнопкой оплаты */
  log('бронь', day, h + ':00', court, 'R' + res, '| шаг оплаты', step, '| платёжная', pay);
  return { res, pay, step, court, sent, net };
}
/* 23.11 владелец: «одновременно 5 агентов ловят, одного мало». Вкладки одного входа держат открытую форму; в момент открытия часа жмут «Book» вразнобой
   (с 02.12 — по AT: 12 агентов в первую секунду, см. ниже; ранние клики UDST отбивает «too soon»), не прошло — сразу перезагрузка и снова, до 40 с.
   Замер 02.12: make_reservation (POST ulap.php) сервер отвечает за ~0,8 с, клики разных контекстов — параллельно; «ответ через 5–15 с» в логе — это опрос страницы раз в 2 с в book(), не UDST.
   Взял один — остальные перед кликом видят R.won и не жмут. Двойная бронь возможна, только если два клика ушли в одну секунду на разные корты: лишнюю не оплачиваем, сгорит сама */
const AGENTS = Math.max(1, +process.env.UDST_AGENTS || 9); /* 20.12: было 15. UDST обрабатывает по 3 запроса разом (LANES) — лишние агенты только растили очередь; 9 = две тройки на первый корт + тройка запасных на второй */ /* 02.12 владелец: «заводим 15 агентов, 1-й в 1-ю секунду … 15-й в 15-ю» — на 08.12 20:00 все 5 отбили за ~5 с */
/* 02.12 владелец «сделай как считаешь нужным»: по секундам (T+0,2/1,2/…/14,2) играл только агент 1 — 19:00 на 09.12 забрали раньше его клика на +0,2 с, агенты 2–15 били в уже занятый час.
   Теперь первые 12 — плотно вокруг открытия: −0,5…+0,6 с с шагом 0,1 (ранние получат «too soon» и уйдут на повтор); 13–15 — страховка +1/+2/+3 с на случай расхождения часов. */
/* 20.12: WAVE — моменты ОТПРАВКИ первой тройки запросов относительно открытия часа (мс). Раньше считали от клика: клик на −0,5 с давал запрос только на ≈+1 с
   (выбор корта ~1 с + скрипты страницы 0,1–0,4 с) — все удачные брони брал агент 1, а в проигранных гонках его опережали (memory 02.12).
   UDST отвечает за ~0,7–0,9 с, а правило «7 дней» проверяет где-то внутри этого времени, поэтому запрос должен уйти ДО открытия. Насколько раньше — меряется без брони
   запросом цены на час, который открывается сегодня (scratchpad udst-cal.js; итог калибровки — в memory-MCP «UDST: гонка переделана»). Ранний получит «too soon» и освободит место следующему */
/* Замеры 20.12 запросом цены (в сети): 12:00 −545 рано / −424 открыто; 13:00 −523 рано / −461 открыто; 14:00 −501 открыто → граница ≈ −0,51 с.
   Для самой брони граница может отличаться (проверка стоит в другом месте обработки) — поэтому тройка растянута: первый сразу за границей цены,
   второй и третий страхуют случай «бронь проверяют раньше, чем цену» (иначе вся тройка получила бы «too soon», а следующая попытка — только через ~1,1 с).
   По логу гонки («→ момент … too soon / не too soon») границу брони уточнить и тройку сжать */
/* 20.12 вечер — замер САМИМ запросом брони на часах, которые UDST закрыл заранее (бронь создаться не может; 27.12 17:00 и 18:00), моменты ухода в сеть:
   −600 «рано»; −544, −464, −391, −266, −246 — уже «после открытия». То есть бронь проходит проверку не позже, чем цена (≈ −515), возможно на 30–50 мс раньше.
   Таймер страницы опаздывает обычно на 5–40 мс, изредка на 150–250 (девять учебных гонок). Поэтому: первый — у самой границы (получит «рано» — потеряет только «полосу»),
   второй — там, где прошли все 10 замеров из 10 (в сети ≥ −481), третий — страховка на случай, если часы разойдутся на ~0,15 с. Было '-500,-400,-270' */
const WAVE = (process.env.UDST_WAVE || '-560,-480,-350').split(',').map(Number);
const AT = (i) => WAVE[i % LANES] ?? 0;
const why = (m) => (String(m).match(/no single unit[^.]*|too soon[^.]*|not available[^.]*|already (booked|reserved)[^.]*|voucher[^.—]*|уже взял агент \d+|Unit[^.]*не загрузился|форма[^;]*|timeout[^.]*/i) || [String(m).slice(0, 90)])[0];
/* 10.12 владелец: «otp считывать, карту я дам» — агент сам платит картой …(udst-card.json) выигранный час: QAR 100, только UDST, только заказанные часы
   (лишние брони R.extra и одинокий час из bookNow не платим). Нет файла карты — автооплата выключена. Не прошла — пуш со ссылкой, платит владелец */
async function autopay(d, day, hs) {
  if (!fs.existsSync(ROOT + '/.secrets/udst-card.json') || Date.now() < Date.parse('2026-12-13T17:50:00+03:00')) return; /* владелец «1»: первая живая оплата — гонка вс 13.12 под присмотром, догонка до этого платить не должна */
  for (const h of hs) {
    if (paid(d.pay[h]) || !/^\d{8}$/.test(String(d.res?.[h]))) continue;
    const once = () => require('./udst-pay.js').pay(d.res[h]).catch((e) => ({ ok: false, why: String(e.message).split('\n')[0].slice(0, 160), early: e.pressed === false }));
    let r = await once();
    if (!r.ok && r.early) { log(day, h + ':00 автооплата R' + d.res[h], 'сбой до нажатия Pay (' + r.why + ') — повторяю один раз'); r = await once(); } /* 20.12: шлюз банка грузился дольше обычного, оплата R20783669 упала ещё до ввода карты, владельцу ушло «оплати сам» — а повтор прошёл. Повторяем только сбой ДО Pay: каждый запуск сам проверяет «уже оплачено» */
    log(day, h + ':00 автооплата R' + d.res[h], JSON.stringify(r));
    if (r.ok) d.pay[h] = CPAID + (r.card ? ' …' + r.card : '');
    else notify('💳 UDST: автооплата не прошла — оплати сам', `${day} ${h}:00–${h + 1}:00, ${d.court?.[h] || 'корт ?'}: ${r.why}. ${PAY_NOW}\n${d.pay[h]}`);
  }
}
async function race(ctx, p0, day, h, court, courts = ['Court # 1', 'Court # 2']) {
  /* 02.12: сайт UDST на HTTP/1.1 — Chromium пускает к хосту 6 соединений на контекст; 12 кликов в одну секунду из одного контекста ждали друг друга (учебная гонка: ответы через 13–14 с вместо 5).
     У каждого агента свой контекст (свой пул соединений) с тем же входом */
  /* 20.12: при выборе корта и после каждого отказа страница Planyo сама запрашивает у UDST цену и список кортов, а это те же 3 «полосы», что и бронь: в учебной гонке повтор после «too soon»
     уходил только через 4–6 с. С −1,5 с и до конца гонки на эти запросы отвечаем странице сами — последним настоящим ответом UDST (K: снят при загрузке формы); к UDST идёт только сама бронь.
     Снимка нет — такие запросы глушим до +2 с (как было) */
  const bad = {}, K = {}, keep = async (r) => { try { const b = r.request().postData() || ''; if (!/ulap\.php/.test(r.url())) return; if (r.status() !== 200) { bad[r.status()] = (bad[r.status()] || 0) + 1; return; }
    const m = /mode=fetch_units/.test(b) ? (new URLSearchParams(b).get('start_time') === String(h) ? 'units' : '') : /mode=fetch_price/.test(b) ? 'price' : ''; if (!m) return;
    const body = await r.text(); if (m === 'units' ? !/Court/.test(body) : !body) return; K[m] = { status: 200, contentType: r.headers()['content-type'] || 'text/html; charset=UTF-8', body }; } catch (_) {} };
  let live = true; p0.on('response', keep); const tF = Date.now();
  const st = await ctx.storageState(), R = { won: null, extra: [], fails: [], lost: {}, lostAt: {}, fly: [], maybe: 0 }, pages = [p0, ...await Promise.all(Array.from({ length: AGENTS - 1 }, () => ctx.browser().newContext({ storageState: st }).then(quiet).then((c) => c.newPage()).then((p) => { p.on('response', keep); return p; })))];
  /* T — ровно HH:00:00 (UDST_T_IN — секунд до «открытия» в учебной гонке, считая от этого места — как в бою: формы грузятся наперегонки с часами).
     Учебная гонка 20.12: одна из 8 форм не открылась за 30 с и пошла на повтор — формы «открывались» 80 с, и ждали её все. Теперь общий срок — T−14 с: кто не успел, догружается сам
     и вступает позже, а роли (первая тройка, вторая тройка, запасные) раздаются в порядке готовности — первая тройка всегда из уже открытых страниц */
  const T = Date.now() + (+process.env.UDST_T_IN * 1000 || until(h) - 500), okAt = new Map([[p0, 0]]);
  /* не пачкой: 8 форм разом — это 24+ запроса к системе брони UDST при трёх «полосах»; в учебных гонках 20.12 дважды из ~14 половина форм не появилась за 30 с. По одной каждые 1,2 с */
  const rdy = new Map(pages.slice(1).map((p, k) => [p, tick(k * 1200).then(() => form(p, day, h)).then(() => { R.seen = true; okAt.set(p, Date.now()); return true; }, (e) => { R.fails.push('прогрев: ' + why(e.message)); return false; })]));
  await Promise.race([Promise.all(rdy.values()), tick(T - 14000 - Date.now())]);
  pages.sort((a, b) => (okAt.get(a) ?? Infinity) - (okAt.get(b) ?? Infinity));
  const S = Math.max(T, Date.now()); /* ровно HH:00:00 (UDST_T_IN — секунд до «открытия» в учебной гонке); S — если медленный прогрев затянулся за HH:00, отсчёт от конца прогрева, иначе гонка не начнётся вовсе */
  /* 20.12 (владелец: «оптимизируй, чтобы шанс был намного выше»). Все агенты жмут «Book» за 9–5 с до открытия, запросы ждут в перехвате (book: held).
     Первая тройка нападающих уходит по расписанию WAVE — так, чтобы UDST проверил запрос сразу после открытия; остальные нападающие стоят наготове и уходят по одному,
     как только UDST ответил на один из трёх (в пути не больше LANES запросов — больше UDST всё равно не обрабатывает).
     court задан (второй час пары) — все на нём. Иначе нападающие бьют в C1 (Court # 1 в приоритете), а тройка запасных держит готовый запрос на C2 и отправляет его,
     как только UDST ответил, что C1 занят (раньше второй корт пробовали через 20–37 с — после перезагрузки формы).
     Правило против двух броней («мне нужен только один»): отказ «занят» → корт закрыт для новых запросов (R.lost) → ждём ответы на запросы, ушедшие раньше отказанного (settle:
     корт мог взять НАШ же запрос — отказ UDST отдаёт быстрее, чем создаёт бронь) → только тогда второй корт. Взяли C1 — запасные свой запрос не отправляют */
  log('гонка', day, h + ':00', court || courts.join(' / '), '| агентов', pages.length, '| снимок ответов UDST для страниц:', K.units ? 'корты ' + K.units.body.replace(/\s+/g, ' ').slice(0, 60) : 'кортов НЕТ', K.price ? '· цена есть' : '· цены НЕТ', Object.keys(bad).length ? '| UDST отвечал на запросы формы не 200: ' + JSON.stringify(bad) : '', `| формы: открыто ${okAt.size} из ${pages.length} за ${((Date.now() - tF) / 1000).toFixed(1)} с, до открытия ${((T - Date.now()) / 1000).toFixed(1)} с`);
  const [C1, C2] = court ? [court] : courts, ns = C2 ? Math.max(1, AGENTS - LANES) : AGENTS, limit = () => +process.env.UDST_LIMIT || (R.seen ? 40e3 : 180e3); /* 24.11: пока форма не открылась ни у кого (сайт UDST лежит у всех) — ловим до 3 мин, а не 40 с */
  let go2, end; const lost1 = new Promise((r) => { go2 = r; }), done = new Promise((r) => { end = r; });
  R.until = S + limit();
  const over = () => !!(R.won || R.res || R.maybe || R.full) || Date.now() > R.until;
  const watch = setInterval(() => { R.until = S + limit(); if (over()) end(); }, 100);
  /* Перед вторым кортом ждём ответы на наши запросы по первому, которые UDST мог проверить РАНЬШЕ отказанного, — корт мог взять один из них (ответ об успехе идёт дольше отказа).
     Замер 20.12: UDST проверяет запрос через ~0,5 с после отправки, разброс — десятки мс. Значит, кандидаты — запросы, ушедшие не позже чем через 0,35 с после самого раннего отказанного (R.lostAt, считает book());
     более поздние UDST проверил уже после него, их не ждём (иначе второй корт задерживался бы ещё на ~0,5 с). Кандидата без ответа ждём до 20 с — дольше book() сам не ждёт и считает бронь возможной (R.maybe) */
  const settle = async (c) => { for (const t0 = Date.now(); !R.res && !R.won && ((R.fly.some((t) => t <= (R.lostAt[c] ?? Date.now())) && Date.now() - t0 < 21e3) || (R.maybe && Date.now() - t0 < 25e3));) await tick(5); };
  /* замер 20.12: UDST рвёт простаивающее соединение через ~5 с; запрос, придержанный 7+ с, открывал новое (+0,3 с). Лёгкий запрос статики незадолго до отправки держит соединение живым (в очередь брони статика не встаёт) */
  const ping = (p) => p.evaluate(() => { const u = [...document.querySelectorAll('link[rel=stylesheet][href], script[src]')].map((x) => x.href || x.src).find((x) => x.startsWith(location.origin)); return u ? fetch(u, { method: 'HEAD', cache: 'no-store' }).then((r) => r.status, () => 0) : 0; }).catch(() => 0);
  if (C2) tick(T + 3000 - Date.now()).then(() => { if (!over() && !R.heard && !R.fly.length && !R.lost[C1]) { R.lost[C1] = true; R.fails.push(`нападающие за 3 с не отправили ни одного запроса — запасные идут на ${C2}`); go2(); } }); /* страницы нападающих сломались — запасные не должны простоять всю гонку */
  /* трогаем только два вида запросов страницы — список кортов и цену; всё остальное (в том числе то, чем страница оформляет удачную бронь) идёт в UDST как есть. Бронь есть или возможна — не трогаем ничего */
  const own = (route) => { const q = route.request(), b = q.postData() || '', m = /mode=fetch_units/.test(b) ? 'units' : /mode=fetch_price/.test(b) ? 'price' : '';
    if (!m || isMake(q) || !live || R.won || R.res || R.maybe || Date.now() < T - 1500) return route.fallback();
    const k = m === 'price' ? K.price : new URLSearchParams(b).get('start_time') === String(h) ? K.units : null;
    return k ? route.fulfill(k) : Date.now() < T + 2000 ? route.abort() : route.fallback(); };
  /* Node завершает процесс на любой «ничьей» ошибке — одна оборвавшаяся страница не должна молча ронять всю гонку (в самопроверке — роняет: там это ошибка кода) */
  const stray = (e) => { if (arg.includes('--selftest')) throw e; R.fails.push('сбой в стороне от гонки (гонка продолжена): ' + why(String((e && e.message) || e))); };
  process.on('unhandledRejection', stray);
  await Promise.all(pages.map(async (p, i) => {
    let my = i < ns ? C1 : C2, fresh = true, open = false;
    await p.route(/ulap\.php/, own).catch(() => {});
    const at = T + (i < LANES ? AT(i) : Math.max(...WAVE) + 30 + i * 10); /* первая тройка — по расписанию; следующие нападающие готовы сразу за ней и уходят, когда освободится место («не больше 3 в пути») */
    /* таймеры этого сервера опаздывают на 20–250 мс (замер 20.12) — последние 25 мс до момента отправки досчитываем циклом */
    const gate = (i < ns ? tick(at - (i < LANES ? 25 : 0) - Date.now()).then(() => { while (i < LANES && Date.now() < at); return i < LANES ? 'now' : true; }) : Promise.race([lost1.then(() => tick((i - ns) * 90)).then(() => true), done.then(() => false)])).then((ok) => { open = !!ok; return ok; }); /* 20.12 ревью: запасной, получивший «гонка окончена», не должен позже выстрелить по второму корту без шлагбаума */
    let routed = true; /* первая тройка: момент отправки отсчитывает страница (ARM), перехват с неё на это время снят; UDST_NO_INPAGE=1 — по-старому, командой из node */
    const G = i < LANES && !process.env.UDST_NO_INPAGE ? { at, wait: gate,
      off: async () => { routed = false; await Promise.resolve(p.unrouteAll({ behavior: 'ignoreErrors' })).catch(() => {}); await Promise.resolve(p.context().unrouteAll({ behavior: 'ignoreErrors' })).catch(() => {}); },
      on: () => { if (routed) return; routed = true; quiet(p.context()).catch(() => {}); if (live) return p.route(/ulap\.php/, own).catch(() => {}); } } : gate;
    (async () => { await tick(T - 3200 + i * 15 - Date.now()); await ping(p); for (let k = 0; i >= LANES && !open && !over(); k++) { await tick(k ? 2000 : T - 1400 + i * 15 - Date.now()); if (!open && !over()) await ping(p); } })(); /* кто ждёт своей очереди дольше (вторая тройка, запасные) — повторяет раз в 2 с, пока не отправит */
    await tick(T - 9000 + i * 500 - Date.now()); /* жмём «Book» за 9–5 с до открытия: запрос ждёт в перехвате и уходит ровно в свой момент */
    if (rdy.has(p)) fresh = await rdy.get(p); /* форма этой страницы ещё грузится (или не открылась — тогда перезагрузит сама) — ждёт только она, не вся гонка */
    for (let n = 0; !over(); n++) {
      try {
        if (!fresh) { const f = await form(p, day, h); R.seen = true; fresh = true; if (over()) return; if (f.taken.includes(h)) { R.full = f.why; return; } if (!f.ok) { fresh = false; await p.waitForTimeout(300); continue; } }
        const r = await book(p, day, h, my, R, open ? null : G);
        if (R.won) R.extra.push(r); else R.won = { ...r, agent: i + 1, n: n + 1, ms: Date.now() - T, at: r.sent - T };
      } catch (e) {
        const m = e.message;
        if (/уже взял агент|не жму|не понадобился/.test(m)) return;
        /* в логе: корт, → момент отправки запроса от открытия (по границе «too soon» видно, когда UDST на самом деле открывает час), за сколько ответил UDST */
        R.fails.push(`агент ${i + 1}·${n + 1} ${my.replace('Court # ', '№')}${e.sent ? ` →${((e.sent - T) / 1000).toFixed(2)}` + (e.ms ? ` (${e.late != null ? 'таймер страницы +' + e.late + ' мс, ' : ''}${e.wire != null ? 'в сеть +' + e.wire + ' мс, ' : ''}ответ ${(e.ms / 1000).toFixed(2)} с${e.conn ? ', новое соед.' : ''}${e.read > 80 ? ', читали ' + (e.read / 1000).toFixed(2) + ' с' : ''})` : '') : ''} +${((Date.now() - T) / 1000).toFixed(1)}с: ${why(m)}`);
        if (/too soon|HTTP 5\d\d/i.test(m)) { await tick(Math.max(at - Date.now(), K.units ? 0 : T + 2000 - Date.now(), Date.now() - T > 6000 ? 7000 : 0)); continue; } /* рано (или сайт захлебнулся) — сразу ещё раз, без перезагрузки формы (она грузится 7–17 с): шесть нападающих по кругу держат все три «полосы» занятыми,
          UDST проверяет наш запрос каждые ~0,3 с, пока час не откроется (страховка от расхождения часов). Через 6 с — реже, чтобы не долбить сайт. Нет снимка списка кортов — не раньше +2 с */
        if (/корт потерян/.test(m) || (/UDST отказал/.test(m) && (TAKEN.test(m) || /свободен только другой корт/.test(m)))) { /* корт занят */
          R.lost[my] = true;
          await settle(my);
          if (over()) return;
          if (my === C1) go2();
          const other = [C1, C2].find((c) => c && !R.lost[c]);
          if (!other) { R.full = `${court || 'оба корта'}: UDST ответил «занято»`; return; }
          my = other; continue;
        }
        fresh = false; /* страница сломалась (список кортов не загрузился, запрос не ушёл, таймаут) — перезагрузить форму */
      }
    }
  }));
  process.off('unhandledRejection', stray); clearInterval(watch); end(); live = false; p0.off('response', keep); await Promise.resolve(p0.unroute(/ulap\.php/, own)).catch(() => {}); /* первая страница живёт дальше (оплата, второй час) — ей снова отвечает сам UDST */
  await Promise.all(pages.slice(1).map((p) => p.context().close().catch(() => {})));
  if ((R.res || R.maybe) && !R.won) notify('🎾 UDST: проверь бронь', `${day} ${h}:00 — бронь ${R.res ? 'R' + R.res : '(номер не виден)'} создана, но агент не довёл её до конца. Открой My Reservations на сайте UDST.`);
  return R;
}
/** 24.11: в 17:59 и 18:59 сайт UDST дважды не открыл форму на прогреве → FATAL ещё до гонки, 5 агентов даже не стартовали. Прогрев больше не роняет запуск: агенты в гонке перезагружают форму сами */
const warm = (p, day, h) => form(p, day, h).catch((e) => { log('прогрев не удался (' + why(e.message) + ') — всё равно иду в гонку'); return { taken: [] }; });
const until = (h) => { const now = doha(), t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h) - 3 * 3600e3 + 500; return Math.max(0, t - Date.now()); };

async function run(now) {
  const n = doha(Date.now() + 150e3), h = now ? doha().getUTCHours() : n.getUTCHours(); /* крон в HH-1:58 (до 20.12 — в :59; оба варианта дают целевой час HH) */
  const day = plus(iso(n), 7);
  const qi = (load(ROOT + '/data/tennis-want.json', []) || []).find((x) => x.date === day && x.status === 'queued' && x.from != null); /* 25.10: заказ со своими часами */
  const last = qi ? qi.from + 1 : FALLBACK; /* последний допустимый старт пары: свои часы владельца сдвигаются на час (19–21 → 20–22) */
  if ([5, 6].includes(dow(day)) || (qi ? h < qi.from || h > last + (qi.to - qi.from) - 1 : h < 18 || h > FALLBACK + 1)) return log('не время', day, h);
  const st = load(STATE, {}), d = (st[day] ||= { got: [], pay: {} });
  const save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
  if (d.done) return log(day, 'уже закрыт');
  if ((load(ROOT + '/data/tennis.json', { booked: [] }).booked || []).filter((x) => x.date === day).reduce((n, x) => n + (x.end - x.start), 0) >= 2) { /* 26.10: 02.11 — два часа UDC разными бронями (FP 19–20 + GV 20–21) тоже «уже есть игра» */ d.done = 'udc'; /* 25.10: один час UDC не повод не брать пару в UDST */ save(); return notify('🎾 UDST не бронирую', `${day}: корт уже подтвердил UDC`); }
  if (!d.got.length && !W.want(day) && !(W.load('tennis-want.json', []) || []).some((x) => x.date === day && x.status === 'queued')) { d.done = 'rules'; save(); return log(day, 'правила недели: не беру'); }
  const want = qi ? (h === qi.from || d.got.includes(h - 1) || (!d.got.length && h === last) ? h : null) : pick(d.got, h);
  if (want === null) return log(day, h, 'нечего брать', d.got);

  const { chromium } = require(PW), b = await chromium.launch();
  let lost = null; /* 02.12: гонка за час проиграна — пуш владельцу, даже если впереди запасная попытка */
  try {
    const ctx = await quiet(await b.newContext({ storageState: fs.existsSync(SESSION) ? SESSION : undefined })), p = await ctx.newPage();
    let w = await warm(p, day, want); /* прогрев: вход и кэш до открытия окна */
    if (until(want) > 150000) { await new Promise((r) => setTimeout(r, until(want) - 115000)); w = await warm(p, day, want); } /* 20.12: крон сдвинут с :59 на :58 — подготовка 9 страниц занимала 26–48 с из 51, а раз из восьми — 80 с; теперь на неё ~105 с */ /* запуск по крону (HH:59) форму второй раз не открывает: запас времени нужнее — 14 агентов открывают свои формы в race до 20 с, а за 9 с до открытия все уже жмут «Book» */
    /* 20.12 владелец: «если заблокирован заранее — и рыпаться не надо, это нужно определять». Список кортов часа UDST отдаёт ещё до открытия окна: пусто или нет нужного корта = закрыто самим UDST, гонки не будет.
       Первый час пары берём только на корте, который не закрыт и на следующий час (пара — на одном корте, 01.11) */
    const mine = side(d, want), ask = async (h) => { if (!w.opts) return null; /* 20.12 ревью: прогрев не удался — формы нет, units() простоял бы 30 с на каждом вызове и гонка опоздала бы */ const u = await units(p, h).catch(() => null); return u && !u.length ? units(p, h).catch(() => null) : u; }; /* пустой список перепроверяем один раз */
    const nextU = mine ? null : await ask(want + 1), nowU = await ask(want); /* час гонки — последним: форма остаётся на нём */
    const courts = ['Court # 1', 'Court # 2'].filter((c) => (!nowU || nowU.includes(c)) && (mine ? c === mine : !nextU || nextU.includes(c)));
    if (w.taken.includes(want) || (!mine && w.taken.includes(want + 1)) || !courts.length) {
      log(day, want + ':00 закрыто заранее (одинокий час не берём), [X]:', w.taken, '| корты часа:', nowU, '| следующего:', nextU);
      if (want > 18 || qi) lost = (w.taken.includes(want) || (nowU && !nowU.length) || (mine && nowU && !nowU.includes(mine)) ? 'UDST закрыл этот час заранее, ещё до открытия брони' : 'следующий час UDST закрыл заранее, пары на одном корте не выйдет') + ' — это не проигранная гонка, пробовать было бесполезно'; /* 18:00 закрыт каждый день — о нём молчим */
    } else {
      /* 20.10: на 26.10 час 18 и 20 забрали за ~15 с, а мы после открытия перезагружали форму и жали «Book» только через 18–20 с.
         Теперь форма открыта заранее, и в момент открытия (T+0,5 с) сразу жмём «Book»; не прошло — прежний цикл с перезагрузкой. */
      const take = (r) => { (d.at ||= {})[want] = new Date().toISOString(); d.got.push(want); d.pay[want] = r.pay; (d.res ||= {})[want] = r.res; (d.court ||= {})[want] = r.court; };
      const R = await race(ctx, p, day, want, mine, courts);
      if (!R.won && !R.seen) d.down = (d.down || 0) + 1; /* за всю гонку форма не открылась ни разу — сайт лежал, а не «занято» */
      if (R.fails.length) log(day, want + ':00 отказы:', R.fails.slice(0, 45).join(' · '));
      if (R.won) { take(R.won); save(); /* 20.12 ревью: до конца автооплаты (~7 мин) бронь жила только в памяти — сбой процесса её терял */ log(day, want + `:00 взял агент ${R.won.agent} (${AGENTS} в гонке), попытка ${R.won.n}, ${R.won.court}, запрос ушёл на ${(R.won.at / 1000).toFixed(2)} с${(R.won.net || {}).wire != null ? ' (в сеть +' + R.won.net.wire + ' мс)' : ''}, ответ за ${((R.won.net || {}).ms / 1000).toFixed(2)} с, готово на +${(R.won.ms / 1000).toFixed(1)} с`); }
      else { log(day, want + ':00 не дали:', R.full || R.fails.slice(-1)[0] || '?'); lost = (R.seen ? 'час забрали быстрее нас' : 'сайт UDST не открывался') + ` (${AGENTS} агентов в гонке)`; }
      if (R.won && d.got.includes(want - 1) && !paid(d.pay[want - 1]) && Date.now() - Date.parse((d.at || {})[want - 1] || 0) > HOLD && (await probe(p, d.pay[want - 1]).catch(() => '?')) === 'closed') { /* 09.12: в 20:00 пуш «2 часа 19–21», а заявка на 19:00 сгорела ещё до 19:45 — sync снял её только в 20:15. Перед объявлением пары проверяем живость прошлого часа */
        const x = want - 1; d.got = d.got.filter((y) => y !== x); delete d.pay[x]; delete (d.res || {})[x]; save(); log(day, x + ':00 заявка сгорела до пары');
        notify('⚠️ UDST: заявка сгорела', `${day} ${x}:00–${want}:00 — не оплачена, UDST её погасил, корта нет. Новая заявка ${want}:00–${want + 1}:00 осталась без пары.`); /* hh ниже объявлен через const — здесь его ещё нет */
      }
      if (R.extra.length) { (d.extra ||= []).push(...R.extra.map((x) => x.res)); notify('🎾 UDST: лишняя бронь — не оплачивай', `${day} ${want}:00 агенты взяли ещё ${R.extra.map((x) => 'R' + x.res + ' (' + x.court + ')').join(', ')} сверх основной R${R.won.res} (${R.won.court}). Лишнюю не оплачивай — UDST снимет её сам примерно через час.`); }
    }
    await ctx.storageState({ path: SESSION }).catch((e) => log('сессию не сохранил:', String(e.message).split('\n')[0].slice(0, 100))); /* 20.12 ревью: умерший браузер не должен отменять оплату взятого часа */
    fs.chmodSync(SESSION, 0o600);
  } finally { await b.close(); }
  if (d.got.includes(want)) { await autopay(d, day, [want]); save(); }

  const hh = (x) => `${x}:00–${x + 1}:00`;
  if (paired(d.got)) {
    const a = d.got.find((x) => d.got.includes(x + 1)); d.done = 'ok';
    notify((payNote(d, [a, a + 1]).startsWith('Оплачено') ? '🎾 UDST: 2 часа взяты и оплачены' : '💳 UDST: заявка на 2 часа — оплати сейчас'), `${day} ${a}:00–${a + 2}:00, ${d.court?.[a] || 'корт ?'}. ${payNote(d, [a, a + 1])}\n${hh(a)}: ${d.pay[a]}\n${hh(a + 1)}: ${d.pay[a + 1]}`);
  } else if (d.got.includes(want)) notify(paid(d.pay[want]) ? '🎾 UDST: 1-й час взят и оплачен' : '💳 UDST: заявка на 1-й час — оплати сейчас', `${day} ${hh(want)}, ${d.court?.[want] || 'корт ?'}. ${paid(d.pay[want]) ? 'Оплачен (' + d.pay[want] + ').' : PAY_NOW} Второй час агент возьмёт в ${want + 1}:00; не дадут — оплаченный час можно отменить в кабинете UDST раньше чем за 24 ч (вернут ваучером).\n${d.pay[want]}`);
  else if (d.got.includes(want - 1)) notify('🎾 UDST: второй час не дали', `${day} ${hh(want)} на ${d.court?.[want - 1] || 'том же корте'} занят — ${hh(want - 1)} остался один.${paid(d.pay[want - 1]) ? ` Он ${d.pay[want - 1]} — если один час не нужен, отмени его в кабинете UDST (раньше чем за 24 ч вернут ваучером).` : ' Если уже оплатил — отмени его в кабинете UDST (раньше чем за 24 ч вернут ваучером).'}`);
  else if (lost && !d.done && hope(d.got, h, last)) notify(`🎾 UDST: ${hh(want)} не дали`, `${day}: ${lost}. Следующая попытка — в ${want + 1}:00.`); /* 02.12 владелец «Да»: без этого пуша при проигрыше первого часа была тишина до запасной пары */
  if (!d.done && !hope(d.got, h, last)) { d.done = 'fail'; notify('🎾 UDST: 2 часа подряд не вышло', `${day}: ${d.down ? `сайт UDST не открывался в момент открытия часов (${d.down} из запусков) — это сбой у них, не «всё занято»` : 'свободной пары 18–22 не было'}. Агент продолжит пробовать каждые 30 мин с 7 до 22: освободится пара — возьмёт и пришлёт ссылку на оплату.`); } /* 03.12 догонка — catchUp(true) */
  save();
}

/** «Upcoming reservations» из кабинета → [{date, start, end, ids, res}]; там только оплаченные (Confirmed), по строке на час; соседние часы склеиваем */
function upcoming(text) {
  const s = text.slice(text.indexOf('Upcoming reservations'), text.indexOf('Cancelled reservations')), out = [];
  for (const m of s.matchAll(/(\d{8})\s+([A-Z][a-z]{2}) (\d{2}), (\d{4})\s+(\d{2}):\d{2} (am|pm)\s+(.+?)\s+Confirmed/g)) {
    const date = `${m[4]}-${String(MON.indexOf(m[2]) + 1).padStart(2, '0')}-${m[3]}`, start = (+m[5] % 12) + (m[6] === 'pm' ? 12 : 0);
    out.push({ date, start, end: start + 1, ids: [m[1]], res: m[7].trim() });
  }
  return out.sort((a, b) => (a.date + String(a.start).padStart(2, '0')).localeCompare(b.date + String(b.start).padStart(2, '0')))
    .reduce((acc, x) => { const p = acc[acc.length - 1]; if (p && p.date === x.date && p.end === x.start) { p.end = x.end; p.ids.push(...x.ids); } else acc.push(x); return acc; }, []);
}
async function gcal(method, path, body) { /* календарь rekilll (тот же токен, что у агента UDC) */
  const c = JSON.parse(fs.readFileSync('/home/admin/mcp-servers/gmail/credentials-cal.json', 'utf8'));
  const t = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token, grant_type: 'refresh_token' }) })).json();
  const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events' + path, { method, headers: { Authorization: 'Bearer ' + t.access_token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('calendar ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return r.status === 204 ? null : (await r.json()).id; /* DELETE → 204 без тела */
}
/** оплаченные игры UDST → календарь; второй оплаченный час дописывает событие дня, а не плодит новое */
async function sync() {
  const { chromium } = require(PW), b = await chromium.launch(); let text;
  try {
    const ctx = await b.newContext({ storageState: SESSION }), p = await ctx.newPage(), home = 'https://udstsport.udst.edu.qa/home';
    await p.goto(home, { waitUntil: 'domcontentloaded', timeout: 60000 }); /* 29.10: networkidle ночью не дожидался (сайт UDST тянет фоновые запросы) — ждём нужный блок ниже */
    if (await p.$('input[name=user_login]:visible')) { await login(p); await p.goto(home, { waitUntil: 'domcontentloaded', timeout: 60000 }); }
    await p.waitForSelector('text=Upcoming reservations', { timeout: 30000 });
    text = await p.innerText("body");
    /* 22.10: «Upcoming» показывает только оплаченные — неоплаченные («Not completed») проверяем по странице каждой брони:
       не оплачено → напоминание раз в 6 ч со ссылками; слетела (Cancelled) → убираем из состояния и пишем владельцу */
    const st0 = load(STATE, {}), today = iso(doha()), RS = (JSON.stringify(st0).match(/user_id=\d+&ppp_rs=[0-9a-f]+/) || [])[0];
    for (const [day, d] of Object.entries(st0)) {
      if (!/^\d{4}-/.test(day) || day < today || !d.res || !RS) continue;
      const unpaid = [], quiet = d.done === 'dropped' || (d.since && Date.now() - Date.parse(d.since) > 12 * 3600e3); /* 01.11 владелец: не оплатил за 12 ч — значит и не будет, про этот день больше не пишем; 03.12: день снят владельцем (dropped) — тоже молчим про неоплату */
      for (const [h, id] of Object.entries(d.res)) {
        if (!/^\d{8}$/.test(String(id))) continue;
        await p.goto(`https://udstsport.udst.edu.qa/booking?calendar=56012&custom-language=EN&mode=reservation_details&reservation_id=${id}&${RS}`, { waitUntil: 'domcontentloaded', timeout: 60000 }); await p.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        const t = await p.innerText("body"), stt = (t.match(/Not completed|Confirmed|Cancelled|Rejected/i) || [''])[0].toLowerCase();
        const drop = (why, loud) => { d.got = d.got.filter((x) => x !== +h); delete d.pay[h]; delete d.res[h]; if (d.done === 'ok' && !paired(d.got)) delete d.done; /* 19.11: сгорел 2-й час 26.11 — день оставался «ok», догонка его пропускала */ if (!quiet || loud) notify(loud ? '❌ UDST отменил оплаченную бронь' : '⚠️ UDST: бронь слетела', `${day} ${h}:00–${+h + 1}:00 ${d.court?.[h] || 'корт ?'} (R${id}) — ${why}`); };
        /* 19.11: UDST (Cancelled by admin) отменил ОПЛАЧЕННЫЕ 22.11 19–21 — агент промолчал (тихий режим «не оплатил за 12 ч» глушил и это) и оставил игру в календаре.
           Оплаченную отмену — всегда пушем и убрать событие дня; если другой час дня ещё оплачен, событие вернётся из «Upcoming» ниже */
        if (/cancel|reject/.test(stt) && /Payments:\s*QAR\s*[1-9]/i.test(t)) {
          drop('отменил сам UDST (Cancelled by admin), оплата вернётся ваучером — пришли код, агент применит его при брони. Игру убрал из календаря.', true); if (!d.got.length) d.done ||= 'dropped'; /* 03.12: день, где отменили всё оплаченное, догонка не перебронирует — решает владелец; остался оплаченный час — достроит пару */
        } else if (/cancel|reject/.test(stt)) { const mine = String(d.pay[h] || '').startsWith(VPAID); drop(mine /* 02.12: час на ваучере отменил сам владелец — пуш врал «не оплачена вовремя» */ ? `бронь отменена (была ${d.pay[h]}). Если UDST вернёт ваучер новым кодом — пришли, агент применит его при брони.` : 'UDST её отменил, скорее всего не была оплачена вовремя.'); if (mine && !d.got.length) d.done ||= 'dropped'; } /* сгоревшую неоплаченную — догонка берёт заново */
        else if (/not completed/.test(stt)) {
          /* 15.11: «Not completed» остаётся и у сгоревшей брони — правду видно только на шаге оплаты. Первые 50 мин не трогаем: владелец может как раз платить */
          const btn = !(d.at?.[h] && Date.now() - Date.parse(d.at[h]) < HOLD) && await p.$('text=/Make online payment/i >> visible=true'); 
          if (btn) { await Promise.all([p.waitForLoadState('load').catch(() => {}), btn.click()]); await p.waitForTimeout(4000); }
          if (btn && /timed out|no longer valid/i.test(await p.innerText("body"))) drop('не оплачена — UDST её погасил, корта нет.');
          else unpaid.push(h);
        }
      }
      if (unpaid.length) d.since ||= new Date().toISOString(); /* первый раз увидели неоплаченной ≈ время брони (sync каждые 30 мин) */
      const hNow = doha().getUTCHours(); /* 23.10: ночью 8 пушей подряд — с 23 до 7 молчим, днём не чаще раза в 2 ч (29.10 20:00 держалась 9+ ч, «~2 ч» не правило) */
      if (unpaid.length && !quiet && hNow >= 7 && hNow < 23 && (!d.remind || Date.now() - Date.parse(d.remind) > 2 * 3600e3)) { /* 15.11: оплатить можно ~1 ч после брони (статус «Cancelled by admin» админ ставит позже, через 2–2,5 ч) */
        d.remind = new Date().toISOString();
        notify('💳 UDST: не оплачено', `${day} ${unpaid.map((h) => h + ':00').join(', ')}, ${d.court?.[unpaid[0]] || 'корт ?'} — оплати картой: без оплаты UDST может снять бронь в любой момент:\n` + unpaid.map((h) => `${h}:00 ${d.court?.[h] || ''}: ${d.pay[h]}`).join('\n'));
      }
    }
    fs.writeFileSync(STATE, JSON.stringify(st0, null, 1));
    await ctx.storageState({ path: SESSION });
  } finally { await b.close(); }
  const st = load(STATE, {}), cal = (st.cal ||= {}), today = iso(doha());
  const ups = upcoming(text), seen = new Set();
  for (const g of ups) {
    /* 19.11: 26.11 — две игры в день (18–19 и 20–22): по одному ключу даты события перетирали бы друг друга каждые 30 мин с пушем. Первая игра дня — ключ дата (как было), следующие — дата@час */
    const ck = ups.find((x) => x.date === g.date) === g ? g.date : g.date + '@' + g.start; seen.add(ck);
    /* 19.11 владелец (не первый раз): номер корта — всегда и везде, в календаре тоже. В «Upcoming» его нет (Resource = Outdoor Tennis Courts) — берём из состояния брони */
    const key = `${g.start}-${g.end}`, have = cal[ck], court = st[g.date]?.court?.[g.start] || '';
    if (have && have.key === key && (have.court || '') === court) continue;
    if (have && have.key !== key && g.date === today) continue; /* 22.10: начавшийся час уходит в «Past» — не урезаем сегодняшнюю игру в календаре (20–22 → 21–22) */
    const hh = (x) => String(x).padStart(2, '0') + ':00:00';
    const ev = { summary: '🎾 Теннис UDST' + (court ? ' · ' + court : ''), location: 'UDST Sport — ' + (court || g.res) + ', Duhail North', description: 'Бронь UDST ' + g.ids.map((x) => 'R' + x).join(', ') + (court ? ', ' + court : '') + ' (оплачено), поставил теннис-агент',
      start: { dateTime: `${g.date}T${hh(g.start)}`, timeZone: 'Asia/Qatar' }, end: { dateTime: `${g.date}T${hh(g.end)}`, timeZone: 'Asia/Qatar' } };
    cal[ck] = { key, court, id: have ? await gcal('PATCH', '/' + have.id, ev) : await gcal('POST', '', ev) };
    fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
    notify('🎾 Игра в календаре', `${g.date} ${g.start}:00–${g.end}:00 · UDST ${court || 'корт ?'} (оплачено)`);
  }
  /* 19.11: отмена (владельцем, UDST, сгорание) не убирала игру из календаря — 22.11 висел после отмены. Будущее событие, которого нет в «Upcoming», удаляем.
     Сегодняшние не трогаем (начавшийся час уходит в «Past»). ponytail: если UDST поменяет вёрстку и разбор вернёт пусто при живых бронях — guard ниже, иначе снесли бы все события */
  if (!ups.length && /Confirmed/.test(text.split('Cancelled reservations')[0])) return log('календарь: Upcoming не разобран — чистку пропускаю');
  for (const [ck, have] of Object.entries(cal)) {
    if (seen.has(ck) || ck.slice(0, 10) <= today) continue;
    await gcal('DELETE', '/' + have.id).catch((e) => log('календарь:', e.message)); delete cal[ck]; fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
    notify('🗑 Игра убрана из календаря', `${ck.slice(0, 10)} ${String(have.key).replace('-', ':00–')}:00 · UDST ${have.court || 'корт ?'} — этой брони в UDST больше нет`);
  }
}

async function check(day) { /* только чтение: что показывает форма */
  const { chromium } = require(PW), b = await chromium.launch(); let watch = false;
  try { const p = await (await b.newContext({ storageState: SESSION })).newPage(); const free = []; for (const h of [18, 19, 20, 21]) { const f = await form(p, day, h); console.log(day, h, f.ok ? 'СВОБОДНО' : 'нет', '|', f.why); if (h === 18) console.log('часы:', f.opts.join(' · ')); if (f.ok) free.push(h + ':00'); }
    /* 19.11 владелец: «проверяй каждый час, работает — бронируй» — --watch пушит только на смене: открылась (флаг OPEN + catchUp) / закрылась (снимает, см. catch внизу) */
    watch = arg.includes('--watch') && !fs.existsSync(OPEN);
    if (arg.includes('--notify') || watch) notify('🎾 UDST: бронь снова работает', `форма открывается; ${day} вечером свободно: ${free.join(', ') || 'ничего'}`);
    if (watch) fs.writeFileSync(OPEN, new Date().toISOString()); } /* 18.11: утренняя проверка после починки сайта */
  finally { await b.close(); }
  if (watch) await catchUp();
}

/** сайт снова открылся: дни сегодня+1…+6 (их окно брони уже открыто), которые вечерний --run пропустил, пока сайт лежал (нет done), — сразу парой по правилам.
    chase (03.12 владелец «если агенты не взяли корт, пускай дальше пробуют»): после --sync днём каждые 30 мин — ещё и дни с проигранной гонкой (done='fail') и одиноким часом:
    освободилась пара (отмена, сгорела чужая неоплаченная бронь ~через 1 ч) — берём. Сегодня тоже (старт не раньше чем через 2 ч), после 21:00 — и +7 (вечерние гонки уже прошли) */
async function catchUp(chase) {
  const st = load(STATE, {}), T = load(ROOT + '/data/tennis.json', { booked: [] }), udc = T.booked || [], queued = W.load('tennis-want.json', []) || [];
  for (let i = chase ? 0 : 1; i <= (chase && doha().getUTCHours() >= 21 ? 7 : 6); i++) { const day = plus(iso(doha()), i), done = st[day]?.done;
    if ([5, 6].includes(dow(day)) || (done && !(chase && done === 'fail')) || (T.udstDropped || {})[day] || udc.filter((x) => x.date === day).reduce((n, x) => n + (x.end - x.start), 0) >= 2
      || (!W.want(day) && !queued.some((x) => x.date === day && x.status === 'queued'))) continue; /* те же отсечки, что в run(); udstDropped — в этот день Pearl, UDST не нужен */
    log(chase ? 'догонка:' : 'watch: догоняю', day, JSON.stringify(await bookNow(day, false, null, chase).catch((e) => ({ err: e.message })))); }
}

/** пара для разовой брони: старт 19 → 20 → 18, оба часа свободны или уже наши; есть одинокий час — только пара с ним; soon — самый ранний старт (сегодня) */
const pairOf = (got, free, soon = 0) => [19, 20, 18].find((h) => h >= soon && [h, h + 1].every((x) => got.includes(x) || free.includes(x)) && (!got.length || got.includes(h) || got.includes(h + 1)));

/** разовая бронь из очереди Джарвиса (want.js): первая пара 18–20/19–21/20–22, где оба часа уже открыты и свободны; одинокий час не берём */
async function bookNow(day, dry, hours, chase) { /* hours [from,to) — владелец выбрал время сам (25.10); иначе пара по правилу */
  const st = load(STATE, {}), d = (st[day] ||= { got: [], pay: {} }), save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 1)), had = d.got.length;
  if (had && (!chase || paired(d.got))) return { ok: true, already: d.got }; /* догонка достраивает одинокий час до пары */
  const { chromium } = require(PW), b = await chromium.launch();
  try {
    const ctx = await quiet(await b.newContext({ storageState: fs.existsSync(SESSION) ? SESSION : undefined })), p = await ctx.newPage(), f = {};
    const HS = hours ? Array.from({ length: hours[1] - hours[0] }, (_, i) => hours[0] + i) : [18, 19, 20, 21];
    for (const h of HS) f[h] = await form(p, day, h);
    const free = HS.filter((h) => f[h].ok), a = hours ? (HS.every((h) => f[h].ok) ? HS[0] : undefined) : pairOf(d.got, free, day === iso(doha()) ? doha().getUTCHours() + 2 : 0); /* 25.10: свои часы — все должны быть свободны; иначе пара 19–21 → 20–22 → 18–20 */
    if (a === undefined || dry) return { ok: false, dry, pair: a ?? null, free };
    for (const h of (hours ? HS : [a, a + 1])) {
      if (d.got.includes(h)) continue; /* одинокий час уже наш */
      const g = await form(p, day, h);
      if (!g.ok) break;
      let r; try { r = await book(p, day, h, side(d, h)); } catch (e) { log(day, h + ':00 не дали:', e.message.slice(0, 160)); break; }
      (d.at ||= {})[h] = new Date().toISOString(); d.got.push(h); d.pay[h] = r.pay; (d.res ||= {})[h] = r.res; (d.court ||= {})[h] = r.court; delete d.since; save(); /* since от старой сгоревшей брони глушил бы напоминания об оплате новой */
    }
    await ctx.storageState({ path: SESSION }); fs.chmodSync(SESSION, 0o600);
    const hh = (x) => `${x}:00–${x + 1}:00`, fresh = d.got.slice(had); /* часы, взятые этим запуском */
    if (hours ? d.got.length === HS.length : paired(d.got)) { d.done = 'ok'; await autopay(d, day, fresh); save(); notify((payNote(d, fresh).startsWith('Оплачено') ? (hours ? '🎾 UDST: взял' : chase ? '🎾 UDST: поймал освободившийся корт' : '🎾 UDST: 2 часа взяты') + ' и оплачены' : '💳 UDST: заявка' + (chase ? ' на освободившийся корт' : '') + ' — оплати сейчас'), `${day} ${a}:00–${hours ? hours[1] : a + 2}:00, ${d.court?.[a] || 'корт ?'}.${fresh.length < d.got.length ? ` ${d.got.filter((h) => !fresh.includes(h)).map((h) => h + ':00').join(', ')} уже был твой, оплатить — только новое.` : ''} ${payNote(d, fresh)}\n${fresh.map((h) => `${hh(h)}: ${d.pay[h]}`).join('\n')}`); /* 03.12: догонка достроила пару — ссылки только на новый час */ /* 25.10: при 1 часе была строка «undefined»; номер корта владелец просит всегда */ return { ok: true, from: a, to: a + 2 }; }
    if (d.got.length > had) notify('🎾 UDST: второй час не дали', `${day} ${hh(d.got[0])} остался один — не оплачивай.`); /* догонка без новой брони молчит */
    return { ok: false, single: d.got };
  } finally { await b.close(); }
}

/** шаг оплаты брони: 'paid' | 'open' (оплату ещё принимают) | 'closed' («timed out») | '?' */
async function probe(p, step) {
  await p.goto(step, { waitUntil: 'domcontentloaded', timeout: 60000 }); await p.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  if (/Status:[^\n]*confirmed/i.test(await p.innerText("body"))) return 'paid';
  const btn = await p.$('text=/Make online payment/i >> visible=true');
  if (btn) { await Promise.all([p.waitForLoadState('load').catch(() => {}), btn.click()]); await p.waitForTimeout(4000); }
  const t = await p.innerText("body");
  return /timed out|no longer valid/i.test(t) ? 'closed' : /Booking Fee/i.test(t) || /FalconPay/.test(p.url()) ? 'open' : '?';
}
/** 15.11 владелец: «надо узнать точно, сколько дают на оплату брони». Берём час в момент открытия, НЕ платим и в udst.json не пишем
    (Джарвис его не покажет, sync не напоминает), каждые 2 мин щупаем шаг оплаты, пока UDST не закроет */
async function measure(day, h) {
  const { chromium } = require(PW), b = await chromium.launch();
  try {
    const p = await (await b.newContext({ storageState: SESSION })).newPage();
    await form(p, day, h); if (until(h) > 25000) { await new Promise((ok) => setTimeout(ok, until(h) - 20000)); await form(p, day, h); }
    await new Promise((ok) => setTimeout(ok, until(h)));
    const r = await book(p, day, h), t0 = Date.now(), at = doha(t0).toISOString().slice(11, 19);
    if (r.res === '?') return log('замер: номер брони не виден — стоп');
    notify('⏱ UDST: замер срока оплаты', `${day} ${h}:00–${h + 1}:00 (R${r.res}) взят в ${at} только для замера — НЕ оплачивай. Пришлю, через сколько минут UDST закроет оплату.`);
    let open = 0;
    for (; Date.now() - t0 < 4 * 3600e3; await p.waitForTimeout(120e3)) {
      const s = await probe(p, r.step), min = (Date.now() - t0) / 60e3;
      log('замер R' + r.res, min.toFixed(1), 'мин:', s);
      if (s === 'paid') return notify('⏱ UDST: замер прерван', `R${r.res} кто-то оплатил через ${Math.round(min)} мин — оплата была открыта минимум столько.`);
      if (s === 'open') open = min;
      if (s === 'closed') return notify('⏱ UDST: на оплату дают ~' + Math.round(min) + ' мин', `Бронь R${r.res} создана в ${at}. Оплата открывалась ещё через ${Math.floor(open)} мин, через ${Math.round(min)} мин — «timed out». Срок: от ${Math.floor(open)} до ${Math.round(min)} мин.`);
    }
    notify('⏱ UDST: оплата открыта 4 ч+', `R${r.res}: за 4 ч UDST оплату так и не закрыл.`);
  } finally { await b.close(); }
}

async function selftest() {
  const A = require('assert'); TEST = true;
  A.equal(pick([], 18), 18); A.equal(pick([], 19), 19); A.equal(pick([], 20), 20); A.equal(pick([18], 20), null); A.equal(pick([19], 20), 20); A.equal(pick([], 21), null); A.equal(pick([20], 21), 21); A.equal(pick([18], 19), 19);
  A.ok(paired([18, 19])); A.ok(!paired([18, 20])); A.ok(paired([18, 20, 21]));
  A.ok(payNote({ pay: { 19: VPAID + " …122", 20: VPAID + " …125" } }, [19, 20]).startsWith("Оплачено")); A.ok(payNote({ pay: { 19: VPAID, 20: "https://x" } }, [19, 20]).startsWith(PAY_NOW)); A.ok(payNote({ pay: { 19: CPAID + " …113", 20: VPAID } }, [19, 20]).startsWith("Оплачено")); A.ok(!paid("https://x") && paid(CPAID)); /* 19.11 ваучеры */
  A.ok(hope([17], 17)); A.ok(hope([], 18)); A.ok(hope([], 19)); A.ok(!hope([], 20)); A.ok(hope([19], 19)); A.ok(hope([20], 20)); A.ok(!hope([19], 20)); A.ok(!hope([17], 20)); /* 26.10: запасная пара 20–22 */ /* 25.10: окно сдвинуто на час (19–21) */
  A.equal(planyoDate('2026-10-22'), 'Oct 22, 2026');
  A.deepEqual([0, 1, 2, 3].map(AT), [...WAVE, WAVE[0]]); A.ok(WAVE.length === LANES && WAVE.every((x) => x < 0 && x > -2000)); /* 20.12: первая тройка уходит до открытия, по одному запросу на «полосу» UDST */
  A.equal(pairOf([], [18, 19, 20, 21]), 19); A.equal(pairOf([], [18, 19]), 18); A.equal(pairOf([], [20, 21]), 20); A.equal(pairOf([], [18, 20]), undefined); /* 03.12 догонка */
  A.equal(pairOf([21], [20]), 20); A.equal(pairOf([19], [18]), 18); A.equal(pairOf([19], [21]), undefined); A.equal(pairOf([], [18, 19, 20, 21], 20), 20); A.equal(pairOf([], [18, 19], 19), undefined);
  A.equal(side({ court: { 19: 'Court # 2' } }, 20), 'Court # 2'); A.equal(side({ court: { 20: 'Court # 1' } }, 19), 'Court # 1'); A.equal(side({ got: [] }, 19), undefined); /* 01.11: второй час — на корте первого */
  const u = upcoming('Upcoming reservations\nBooking ID\tDate\tTime\tResource\tStatus\n20500001\tOct 22, 2026\t09:00 pm\tOutdoor Tennis Courts\tConfirmed\n20500000\tOct 22, 2026\t08:00 pm\tOutdoor Tennis Courts\tConfirmed\n20500002\tOct 25, 2026\t12:00 pm\tOutdoor Tennis Courts\tConfirmed\nCancelled reservations\n18968185\tFeb 01, 2026\t09:00 pm\tOutdoor Tennis Courts\tCancelled');
  A.deepEqual(u.map((g) => [g.date, g.start, g.end, g.ids.length]), [['2026-10-22', 20, 22, 2], ['2026-10-25', 12, 13, 1]]);
  let gotos = 0; const dead = { goto: async () => { gotos++; }, waitForSelector: () => Promise.reject(new Error('timeout')), innerText: async () => 'Loading…', url: () => 'https://x/booking?ppp_rs=secret' };
  await form(dead, '2026-11-30', 18).then(() => A.fail('должно упасть'), (e) => { A.equal(gotos, 2); A.ok(/после перезагрузки/.test(e.message) && !/secret/.test(e.message)); }); /* 23.11: один повтор, сессия Planyo в текст не попадает */
  let g2 = 0; const flaky = { ...dead, goto: async () => { if (!g2++) throw new Error('page.goto: net::ERR_TIMED_OUT at https://x'); } };
  await form(flaky, '2026-11-30', 18).then(() => A.fail('должно упасть'), (e) => { A.equal(g2, 2); A.ok(/после перезагрузки/.test(e.message)); }); /* 24.11: сбой goto тоже повторяется */
  A.deepEqual((await warm(dead, '2026-11-30', 18)).taken, []); /* 24.11 18:59: неудачный прогрев не роняет запуск — дальше гонка 5 агентов */
  const fake = () => { let c = false; return { $$eval: async () => ['---', 'Court # 1'], selectOption: async () => {}, fill: async () => {}, innerText: async () => (c ? 'Your reservation ID is R20000001' : 'form'),
    click: async () => { c = true; }, route: async () => {}, unroute: async () => {}, waitForResponse: async () => null, waitForLoadState: async () => {}, waitForTimeout: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))), url: () => 'https://x/booking', $: async () => null }; };
  const RR = {}, b1 = await book(fake(), '2099-01-01', 20, null, RR).then((r) => r, (e) => e), b2 = await book(fake(), '2099-01-01', 20, null, RR).then(() => null, (e) => e);
  A.equal(b1.res, '20000001', b1.message); A.ok(b2 && /уже взял агент/.test(b2.message)); A.equal(RR.res, '20000001'); /* 24.11: номер брони есть — второй раз никто не жмёт */
  /* 20.12: запрос брони идёт через перехват. net() — страница с «сетью»: reset — сколько раз выбор корта слетит в Unassigned, reply — что ответит UDST; sentTo — корты реально отправленных запросов */
  const net = (reply, reset = 0) => { let sel = '---', on = null, done; const sentTo = [], page = { sentTo, $$eval: async () => ['---', 'Court # 1', 'Court # 2'], selectOption: async (q, v) => { if (/assignment1/.test(q)) sel = v; }, fill: async () => {}, innerText: async () => 'form', url: () => 'https://x/booking', $: async () => null,
    waitForTimeout: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))), route: async (_, fn) => { on = fn; }, unroute: async () => { on = null; }, waitForResponse: () => new Promise((r) => { done = r; }),
    click: async () => { const req = { url: () => 'https://x/planyo/ulap.php', postData: () => 'mode=make_reservation&assignment1=' + encodeURIComponent(reset-- > 0 ? 'Unassigned' : sel) };
      setTimeout(() => on && on({ request: () => req, abort: async () => {}, continue: async () => { sentTo.push(new URLSearchParams(req.postData()).get('assignment1')); done({ request: () => req, json: async () => reply }); } }), 1); } }; return page; };
  const SOON = { response_code: 4, response_message: 'It is too soon to make this reservation. You must wait' }, ok = (p, c, R, gate) => book(p, '2099-01-01', 20, c, R, gate).then((r) => r, (e) => e);
  let pg = net(SOON, 1), r1 = await ok(pg, 'Court # 2'); A.ok(/too soon/.test(r1.message), r1.message); A.deepEqual(pg.sentTo, ['Court # 2']); /* слетевший выбор корта не уходит в UDST: выбираем заново и жмём ещё раз */
  pg = net(SOON); r1 = await ok(pg, 'Court # 1', { lost: { 'Court # 1': true } }); A.ok(/корт потерян/.test(r1.message), r1.message); A.deepEqual(pg.sentTo, []); /* корт признан занятым — запрос не отправляется */
  pg = net(SOON); r1 = await ok(pg, 'Court # 2', {}, Promise.resolve(false)); A.ok(/не понадобился/.test(r1.message), r1.message); A.deepEqual(pg.sentTo, []); /* запасной: гонку выиграли без него */
  pg = net(SOON); r1 = await ok(pg, 'Court # 2', { maybe: 1 }); A.ok(/уже взял агент/.test(r1.message), r1.message); A.deepEqual(pg.sentTo, []); /* у соседа ответ без отказа — никто больше не отправляет */
  const R3 = {}; pg = net({ response_code: 0, data: { reservation_id: 20000002 } }); r1 = await ok(pg, 'Court # 1', R3); A.equal(r1.res, '20000002', r1.message); A.equal(R3.res, '20000002'); A.equal(R3.maybe, 1); A.deepEqual(R3.fly, []); /* номер брони берётся прямо из ответа */
  pg = net({ response_code: 4, response_message: 'Reservation ID 20000003 exists. Unknown reason' }); r1 = await ok(pg, 'Court # 1', {}); A.ok(/UDST отказал/.test(r1.message) && !r1.res, r1.message); /* незнакомый отказ — не бронь, даже если в тексте есть номер */
  /* 20.12: гонка целиком на подставном UDST и в ВИРТУАЛЬНОМ времени — ничего не ждём по-настоящему, и подвисания нашего сервера (замер 20.12: до 0,6 с) проверке не мешают.
     Модель по замерам: LANES «полос»; запрос идёт до UDST net мс; через chk мс после начала обработки UDST проверяет «7 дней» и занятость корта; ответ уходит через svc мс (успех — ещё +slow).
     b — когда UDST открывает час (мс от HH:00); rival — когда соперник забирает корт (мс от открытия); stalls — подвисания НАШЕГО сервера [от, до], мс от HH:00;
     e5 / drop / reset — сбои: ответ 503, ответ потерян в пути, выбор корта в форме слетел */
  const sim = async (o = {}) => {
    const { court = null, b = 0, rival = {}, slow = 0, noId = false, html = false, svc = () => 620, chk = 420, jit = () => 0, more = 450, net = 65, e5 = () => false, drop = () => false, reset = () => false, stalls = [] } = o; /* more — на сколько дольше «рано» идёт ответ, когда час уже открыт */
    const real = { now: Date.now, st: global.setTimeout, si: global.setInterval, ct: global.clearTimeout, ci: global.clearInterval, log: console.log };
    let vt = real.now(), seq = 0, calls = 0, fin = false; const q = [], T = vt + 30000; /* UDST_T_IN 30 с от входа в гонку; формы открываются по одной каждые 1,2 с, по 1,5 с каждая */
    const hold = (at) => { for (const [x, y] of stalls) if (at >= T + x && at < T + y) return T + y; return at; }; /* наш сервер «замер»: всё, что должно было случиться у нас в это время, случится в конце */
    const add = (fn, ms, every, srv, a) => { const t = { id: ++seq, at: vt + Math.max(0, +ms || 0), fn, every, a }; if (!srv) t.at = hold(t.at); q.push(t); return t.id; };
    const S = (fn, ms) => add(fn, ms, 0, true); /* событие на стороне UDST — от наших подвисаний не зависит */
    const C = (fn, ms) => add(fn, ms, 0, false); /* событие на нашей стороне */
    const srv = { busy: 0, q: [], own: {}, sent: [], n: 0, side: 0, Tb: T + b };
    for (const [c, ms] of Object.entries(rival)) S(() => { srv.own[c] ||= 'они'; }, srv.Tb + ms - vt);
    const serve = () => { while (srv.busy < LANES && srv.q.length) { const r = srv.q.shift(), dur = svc(), cj = Math.max(20, chk + jit()); srv.busy++;
      S(() => { let extra = !r.units && !r.price && vt >= srv.Tb ? more : 0;
        if (r.units) r.reply = { json: ['Court # 1', 'Court # 2'].filter((c) => !srv.own[c]) };
        else if (r.price) r.reply = { text: '<span class=pr_err>too soon</span>' };
        else if (e5(r)) { r.reply = { status: 503 }; r.rec.say = '503'; }
        else if (vt < srv.Tb) { r.reply = { json: SOON }; r.rec.say = 'рано'; }
        else { const c = /^Court/.test(r.court) ? r.court : ['Court # 1', 'Court # 2'].find((x) => !srv.own[x]); /* запрос без корта (Unassigned): UDST сам даёт любой свободный */
          if (!c || srv.own[c]) { r.reply = { json: { response_code: 4, response_message: /^Court/.test(r.court) ? `Sorry, ${r.court} is not available for this time` : 'Sorry, no single unit is available for this time' } }; r.rec.say = 'занят'; }
          else { srv.own[c] = 'мы'; r.rec.say = 'взял'; r.id = 20000100 + srv.n++; extra += slow; r.reply = noId ? { json: { response_code: 0, response_message: '' } } : html ? { text: '<html>Thank you</html>' } : { json: { response_code: 0, data: { reservation_id: r.id } } }; } }
        S(() => { srv.busy--; serve(); if (r.rec && drop(r)) { r.rec.say += ', ответ потерян'; return; } S(() => C(() => { if (r.rec) r.rec.ans = vt; r.done(r); }, 0), net); }, Math.max(0, dur - cj) + extra);
      }, Math.min(cj, dur)); } };
    const mk = (loaded, slow1 = 0) => { let sel = '---', opts = ['---', 'Court # 1', 'Court # 2'], text = 'form', hs = [], ws = [], ls = [], rq = [], loads = loaded ? 1 : 0, arm = null; /* arm — взвод ARM в «странице» */
      const seen = (body, y) => { const resp = { url: () => 'https://x/planyo/ulap.php', request: () => ({ postData: () => body }), status: () => y.status || 200, headers: () => ({ 'content-type': 'text/html' }), text: async () => y.text || JSON.stringify(y.json) }; for (const fn of ls) fn(resp); };
      const xhr = (body, rec) => { const req = { url: () => 'https://x/planyo/ulap.php', postData: () => body }, chain = hs.slice(); let k = chain.length; /* перехваты, стоявшие в момент запроса: последний добавленный — первый */
        const back = (r) => { const y = r.reply, resp = { request: () => req, status: () => y.status || 200, json: async () => { if (!('json' in y)) throw new Error('не JSON'); return y.json; }, text: async () => y.text || JSON.stringify(y.json || '') };
          if (r.units || r.price) seen(body, y);
          if (r.units) { opts = ['---', ...y.json]; sel = '---'; } /* Planyo перерисовал список кортов — выбор слетел */
          else if (r.price) { /* цена на странице — на бронь не влияет */ }
          else if (r.id) C(() => { text = 'Your reservation ID is R' + r.id; }, 300); /* страница подтверждения */
          else if (!y.status) { text = 'form ' + y.json.response_message; opts = ['---']; xhr('mode=fetch_units&start_time=20'); } /* после отказа Planyo сам перезапрашивает корты */
          const w = ws; ws = []; for (const x of w) (x[0](resp) ? x[1](resp) : ws.push(x)); };
        const out = () => { if (rec) { rec.at = vt; srv.sent.push(rec); for (const fn of rq.slice()) fn(req); } else srv.side++; S(() => { srv.q.push({ court: new URLSearchParams(body).get('assignment1'), units: /fetch_units/.test(body), price: /fetch_price/.test(body), rec, done: back }); serve(); }, net); };
        const route = { request: () => req, abort: async () => {}, continue: async () => out(), fulfill: async (k) => { C(() => { if (/fetch_units/.test(body)) { opts = ['---', ...JSON.parse(k.body)]; sel = '---'; } }, 0); }, fallback: async () => (k ? chain[--k](route) : out()) }; C(() => route.fallback(), 1); };
      return { on: (ev, fn) => { if (ev === 'request') rq.push(fn); else if (ev === 'response') ls.push(fn); }, off: (ev, fn) => { if (ev === 'request') rq = rq.filter((x) => x !== fn); }, $$eval: async () => opts.slice(), selectOption: async (qs, v) => { if (/assignment1/.test(qs)) { sel = v; xhr('mode=fetch_price&start_time=20'); } else { opts = ['---']; xhr('mode=fetch_units&start_time=' + v); } }, fill: async () => {}, innerText: async () => text, url: () => 'https://x/booking', $: async () => null,
        waitForSelector: async () => true, waitForLoadState: async () => {}, waitForTimeout: (ms) => new Promise((r) => C(r, ms)), evaluate: async (fn, a) => { if (fn === ARM) { arm = { court: a.court, at: a.at, state: 'armed' }; return; } if (fn === PEEK) return { state: arm ? arm.state : undefined, done: null }; if (fn === DISARM) { if (arm && (arm.state === 'armed' || arm.state === 'waiting')) arm.state = 'off'; return; } return a === undefined ? 200 : { ok: true, why: '', opts: [], taken: [] }; },
        goto: async () => { if (loads++) await new Promise((r) => C(r, 7000)); else if (slow1) await new Promise((r) => C(r, slow1)); arm = null; sel = '---'; opts = ['---', 'Court # 1', 'Court # 2'].filter((c) => !srv.own[c]); text = 'form'; /* перезагрузка формы — 7 с */
          if (!o.noK) { seen('mode=fetch_units&start_time=20', { json: opts.slice(1) }); seen('mode=fetch_price&start_time=20', { text: '<span class=pr_err>too soon</span>' }); } }, /* при загрузке формы страница сама спрашивает корты и цену — гонка снимает эти ответы */
        route: async (_, fn) => { hs.push(fn); }, unroute: async (_, fn) => { hs = hs.filter((x) => x !== fn); }, unrouteAll: async () => { hs = []; }, waitForResponse: (pred) => new Promise((r) => ws.push([pred, r])), context: () => ({ close: async () => {}, unrouteAll: async () => {}, route: async () => {} }),
        click: async () => { const c = reset() ? 'Unassigned' : sel, body = 'mode=make_reservation&assignment1=' + encodeURIComponent(c), g = arm;
          if (g && g.state === 'armed') { if (c !== g.court) { g.state = 'reset:' + c; return; } g.state = 'waiting'; C(() => { if (g.state !== 'waiting') return; g.state = 'sent'; xhr(body, { court: c }); }, g.at - vt); return; } /* обёртка ARM: запрос уходит по таймеру страницы */
          xhr(body, { court: c }); } }; };
    let made = 0; const ctx = { route: async () => {}, newPage: async () => mk(false, (o.slowPages || [])[made++] || 0), storageState: async () => ({}), browser: () => ({ newContext: async () => ctx }) };
    Date.now = () => (++calls > 20000 ? ++vt : vt); /* цикл-досчёт в гонке крутит Date.now(): после 20 тыс. вызовов подряд время идёт само */
    global.setTimeout = (fn, ms, ...a) => add(fn, ms, 0, false, a); global.setInterval = (fn, ms, ...a) => add(fn, ms, Math.max(1, +ms || 1), false, a);
    global.clearTimeout = global.clearInterval = (id) => { const k = q.findIndex((t) => t.id === id); if (k >= 0) q.splice(k, 1); };
    if (!o.loud) console.log = () => {};
    process.env.UDST_T_IN = '30';
    try {
      const loop = new Promise((ok, bad) => { let idle = 0; const step = () => { if (fin) return ok(); calls = 0;
        if (!q.length) return ++idle > 20000 ? bad(new Error('подставная гонка зависла: не осталось ни одного таймера')) : setImmediate(step);
        idle = 0; let k = 0; for (let i = 1; i < q.length; i++) if (q[i].at < q[k].at || (q[i].at === q[k].at && q[i].id < q[k].id)) k = i;
        const t = q[k]; vt = Math.max(vt, t.at); if (t.every) t.at = hold(vt + t.every); else q.splice(k, 1);
        try { t.fn(...(t.a || [])); } catch (e) { return bad(e); } setImmediate(step); }; setImmediate(step); });
      const R = await Promise.race([race(ctx, mk(true), '2099-01-01', 20, court), loop.then(() => { throw new Error('подставная гонка: часы остановились раньше гонки'); })]);
      A.equal(R.until - 40e3, T, 'модель времени разошлась с гонкой');
      const at = (x) => (x == null ? null : x - srv.Tb); let peak = 0;
      for (const x of srv.sent) peak = Math.max(peak, srv.sent.filter((y) => y.at <= x.at && (y.ans ?? y.at + 20e3) > x.at).length);
      return { R, own: srv.own, sent: srv.sent.map((x) => ({ court: x.court, at: at(x.at), ans: at(x.ans), say: x.say })), peak, ours: Object.values(srv.own).filter((x) => x === 'мы').length, side: srv.side, end: vt - srv.Tb, won: R.won && R.won.court, wonAt: R.won ? R.won.at + T - srv.Tb : null };
    } finally { fin = true; Date.now = real.now; global.setTimeout = real.st; global.setInterval = real.si; global.clearTimeout = real.ct; global.clearInterval = real.ci; console.log = real.log; delete process.env.UDST_T_IN; }
  };
  let dbl = 0; const C1 = 'Court # 1', C2 = 'Court # 2', on = (c) => (x) => x.court === c, show = (z) => JSON.stringify({ own: z.own, full: z.R.full, won: z.won, wonAt: z.wonAt, maybe: z.R.maybe, res: z.R.res, peak: z.peak, sent: z.sent.map((x) => `${String(x.court).slice(-1)}@${x.at}→${x.ans}:${x.say}`), fails: z.R.fails });
  /* защита — должна держаться при ЛЮБОМ раскладе времени и сбоев: не больше одной брони, не больше LANES запросов в пути, в запросе всегда нужный корт, о своей брони гонка знает */
  const safe = (z, o = {}) => { const m = show(z) + ' | ' + JSON.stringify(o, (k, v) => (typeof v === 'function' ? undefined : v));
    if (o.loose) dbl += z.ours > 1; else A.ok(z.ours <= 1, 'две брони: ' + m); A.ok(z.peak <= LANES, 'в пути больше ' + LANES + ' запросов: ' + m); A.ok(z.sent.every((x) => (o.court ? x.court === o.court : x.court === C1 || x.court === C2)), 'запрос не на тот корт: ' + m);
    A.ok(!z.ours || z.R.won || z.R.res || z.R.maybe, 'бронь есть, а гонка о ней не знает: ' + m); A.ok(!z.R.won || z.R.won.res === '?' || z.own[z.R.won.court] === 'мы', 'в отчёте не тот корт: ' + m); return z; };
  const go = async (o) => safe(await sim(o), o), CK = 65 + 420, ck = (i) => WAVE[i] + CK; /* когда UDST проверит i-й запрос первой тройки (мс от HH:00) */
  let z = await go({ b: ck(1) - 5 }); /* час открылся между проверками 1-го и 2-го запроса, соперников нет: Court # 1 берёт 2-й запрос, на второй корт не уходит ничего */
  A.ok(z.won === C1 && z.R.won.agent === 2 && z.sent[0].say === 'рано' && !z.sent.some(on(C2)) && Math.abs(z.sent.find((x) => x.say === 'взял').at + CK - 5) <= 3, show(z));
  z = await go({ b: ck(1) - 5, rival: { [C1]: -1 } }); /* Court # 1 забрали раньше нас: запасной берёт Court # 2 меньше чем через 1,2 с после открытия — и только после ответов на более ранние запросы по первому корту */
  { const f2 = z.sent.filter(on(C2))[0], no = z.sent.find((x) => x.court === C1 && x.say === 'занят'); A.ok(z.won === C2 && f2.at < 1500 && z.sent.filter((x) => x.court === C1 && x.at <= no.at + 350).every((x) => x.ans <= f2.at), show(z)); log('самопроверка: первый корт заняли раньше нас — запрос на второй ушёл через', f2.at, 'мс после открытия'); }
  z = await go({ b: ck(1) - 5, rival: { [C1]: -1, [C2]: -1 } }); /* оба корта забрали: гонка кончается за секунды, а не через 40 с перезагрузок */
  A.ok(!z.won && z.R.full && z.ours === 0 && z.end < 5000 && z.sent.length <= 12, show(z));
  z = await go({ b: ck(0) - 5, slow: 1800 }); /* взяли Court # 1 первым запросом, но ответ об успехе идёт на 1,8 с дольше, чем отказы соседям: второй корт НЕ трогаем (24.11 «мне нужен только один») */
  A.ok(z.won === C1 && z.R.won.agent === 1 && !z.sent.some(on(C2)), show(z));
  z = await go({ b: ck(0) - 5, slow: 600, noId: true }); /* номера брони в ответе нет — он появляется на странице: бронь одна, номер найден */
  A.ok(z.won === C1 && /^200001\d\d$/.test(z.R.won.res) && !z.sent.some(on(C2)), show(z));
  z = await go({ b: ck(0) - 5, slow: 600, html: true }); /* ответ об успехе вообще не JSON — всё равно никто больше ничего не отправляет, номер берём со страницы */
  A.ok(z.won === C1 && /^200001\d\d$/.test(z.R.won.res) && !z.sent.some(on(C2)), show(z));
  z = await go({ b: ck(0) - 5, drop: (r) => r.id }); /* ответ об успехе потерялся в пути: соседям UDST говорит «занято» — второй корт не берём, владельцу уйдёт «проверь бронь» */
  A.ok(z.ours === 1 && z.own[C1] === 'мы' && !z.sent.some(on(C2)) && z.R.maybe, show(z));
  z = await go({ court: C2, b: ck(1) - 5, rival: { [C2]: -1 } }); /* второй час пары: корт задан и занят — другой корт не берём */
  A.ok(!z.won && z.R.full && z.ours === 0, show(z));
  z = await go({ b: ck(2) + 500 }); /* UDST открыл час на 0,5 с позже последнего запроса тройки: вся тройка «рано», берёт вторая тройка */
  A.ok(z.won === C1 && z.sent.filter((x) => x.say === 'рано').length >= 3 && !z.sent.some(on(C2)), show(z)); const lateBy = z.sent.find((x) => x.say === 'взял').at + CK;
  z = await go({ b: 6000 }); /* часы UDST отстают на 6 с: продолжаем повторять и всё равно берём */
  A.ok(z.won === C1 && !z.sent.some(on(C2)), show(z)); const lateBy6 = z.sent.find((x) => x.say === 'взял').at + CK;
  { let n = 0; z = await go({ b: ck(0) - 5, e5: () => n++ < 3 }); } /* сайт в момент открытия трижды ответил 503: это не бронь и не «занято» — повторяем и берём */
  A.ok(z.won === C1 && z.sent.filter((x) => x.say === '503').length === 3, show(z));
  z = await go({ b: ck(0) - 5, stalls: [[WAVE[0] - 60, WAVE[2] + 200]] }); /* наш сервер «замер» ровно на время отправки тройки: уходят с опозданием, но берут */
  A.ok(z.won === C1 && z.sent[0].at + ck(0) - 5 >= WAVE[2] + 200, show(z));
  { let n = 0; z = await go({ b: ck(1) - 5, reset: () => n++ % 2 === 0 }); } /* выбор корта слетает на каждом втором клике: без корта не уходит ни один запрос */
  A.ok(z.won === C1, show(z));
  z = await go({ b: ck(1) - 5, slowPages: [30000, 9000] }); const bb = ck(1) - 5; /* две формы из восьми открываются 30 и 9 с (срок — 6 с): гонка их не ждёт, первая тройка — из готовых страниц, уходит по расписанию */
  A.ok(z.won === C1 && z.sent.slice(0, 3).every((x, i) => Math.abs(x.at + bb - WAVE[i]) <= 3), show(z));
  /* случайные расклады: время открытия, соперники, скорость UDST, подвисания нашего сервера, сбои — защита обязана держаться всегда; где корт свободен и сбоев нет — обязаны взять */
  let seed = +process.env.UDST_SIM_SEED || 20261220; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }, R_ = (a, c) => Math.round(a + rnd() * (c - a));
  let wins = 0, free = 0; const NS = +process.env.UDST_SIM_N || 300, JM = +process.env.UDST_SIM_J || 160; /* UDST_SIM_N / _SEED / _J — прогнать больше раскладов; разброс больше ±170 мс — двойные брони только считаем (правило settle рассчитано на 350 мс) */
  for (let k = 0; k < NS; k++) { const hard = rnd() < 0.4, o = { k, b: R_(-600, 3000), slow: [0, 0, 300, 1500, 4000][R_(0, 4)], noId: rnd() < 0.15, html: rnd() < 0.05, chk: R_(200, 600), more: R_(0, 900), net: R_(40, 130), rival: {}, stalls: [] }, J = R_(0, JM); o.jit = () => R_(-J, J); if (J > 170) o.loose = true; /* разброс момента проверки у UDST до ±0,16 с */
    if (rnd() < 0.25) o.court = rnd() < 0.5 ? C1 : C2; if (rnd() < 0.5) o.rival[C1] = R_(-50, 2500); if (rnd() < 0.3) o.rival[C2] = R_(-50, 5000);
    for (let i = R_(0, 3); i > 0; i--) { const x = R_(-1500, 3000); o.stalls.push([x, x + R_(30, 700)]); }
    if (rnd() < 0.2) o.slowPages = Array.from({ length: 8 }, () => (rnd() < 0.3 ? R_(2000, 40000) : 0)); /* часть форм открывается дольше срока */
    o.svc = () => R_(450, 900); if (hard) { const p5 = rnd() * 0.15, pr = rnd() * 0.4, pd = rnd() < 0.3 ? 0.05 : 0; o.e5 = () => rnd() < p5; o.reset = () => rnd() < pr; o.drop = () => rnd() < pd; }
    z = await go(o); const can = !hard && (o.court ? o.rival[o.court] == null : o.rival[C1] == null || o.rival[C2] == null);
    if (can) { free++; A.ok(o.loose ? z.ours >= 1 : z.ours === 1, 'корт был свободен, а мы его не взяли: ' + show(z) + ' | ' + JSON.stringify(o)); } wins += z.ours; }
  log(`самопроверка гонки: ${NS} случайных раскладов — ${dbl ? 'ДВОЙНЫХ БРОНЕЙ ' + dbl + ' (при разбросе больше расчётного)' : 'ни одной двойной брони'}, взято ${wins}, из ${free} раскладов со свободным кортом взяты все; опоздание при позднем открытии: +0,5 с → ${lateBy} мс, +6 с → ${lateBy6} мс после открытия`);
  console.log('selftest ok');
}

const arg = process.argv.slice(2);
(async () => {
  if (arg.includes('--selftest')) return selftest();
  if (arg.includes('--check')) { const d = arg[arg.indexOf('--check') + 1]; return check(/^\d{4}-\d\d-\d\d$/.test(d || '') ? d : plus(iso(doha()), arg.includes('--watch') ? 6 : 7)); } /* 19.11: «--check --watch» читал --watch как дату; +6 — на +7 днём всё «too soon» */
  if (arg.includes('--run')) return run(arg.includes('--now'));
  if (arg.includes('--race-test')) { /* 23.11: учебная гонка 5 агентов на дату ≥9 дней вперёд — UDST отбивает «too soon», брони не будет; проверка механики */
    const i = arg.indexOf('--race-test'), day = arg[i + 1], h = +arg[i + 2] || 20;
    if (!/^\d{4}-\d\d-\d\d$/.test(day || '') || Date.parse(day) - Date.parse(iso(doha())) < 9 * 864e5) throw new Error('--race-test ГГГГ-ММ-ДД ЧАС: только дата ≥9 дней вперёд (там бронь невозможна)');
    const { chromium } = require(PW), b = await chromium.launch(); try { const ctx = await quiet(await b.newContext({ storageState: SESSION })), p = await ctx.newPage(); await form(p, day, h); const t0 = Date.now(), R = await race(ctx, p, day, h, arg.includes('--court') ? arg[arg.indexOf('--court') + 1] : null);
      return console.log('RACE', JSON.stringify({ won: R.won && R.won.res, extra: R.extra.length, full: R.full, fails: R.fails.length, s: Math.round((Date.now() - t0) / 1000) }), '\n' + R.fails.slice(0, 60).join('\n')); } finally { await b.close(); } }
  if (arg.includes('--measure')) { const i = arg.indexOf('--measure'); return measure(arg[i + 1], +arg[i + 2]); } /* --measure ГГГГ-ММ-ДД ЧАС */
  if (arg.includes('--probe')) { const { chromium } = require(PW), b = await chromium.launch(); try { const p = await (await b.newContext({ storageState: SESSION })).newPage(), RS = (fs.readFileSync(STATE, 'utf8').match(/user_id=\d+&ppp_rs=[0-9a-f]+/) || [])[0]; for (const id of arg.slice(arg.indexOf('--probe') + 1)) console.log('R' + id, await probe(p, `https://udstsport.udst.edu.qa/booking?calendar=56012&custom-language=EN&mode=reservation_details&reservation_id=${id}&${RS}`)); } finally { await b.close(); } return; }
  if (arg.includes('--sync')) { await sync(); fs.rmSync(FAILS, { force: true }); /* удачная проверка — счётчик сбоев с нуля */
    const hN = doha().getUTCHours(); if (hN >= 7 && hN < 22 && !arg.includes('--no-chase')) await catchUp(true).catch((e) => log('догонка упала:', e.message)); return; } /* 03.12: догонка в том же процессе после sync — не пишут udst.json одновременно; ночью не берём (оплатить за час некому). ponytail: блокировки udst.json нет — держимся на расписании (:15/:45 против гонок в :59); станет долгой — общий lock-файл */
  if (arg.includes('--book')) { const hs = arg.includes('--hours') ? arg[arg.indexOf('--hours') + 1].split('-').map(Number) : null; return console.log('RESULT ' + JSON.stringify(await bookNow(arg[arg.indexOf('--book') + 1], arg.includes('--dry'), hs))); }
  console.log('usage: --run [--now] | --sync | --check [ГГГГ-ММ-ДД] | --selftest');
})().catch((e) => { log('FATAL', e.message); process.exitCode = 1; if (arg.includes('--selftest')) return;
  if (arg.includes('--watch')) { if (/^UDST закрыл онлайн-бронь/.test(e.message) && fs.existsSync(OPEN)) { fs.rmSync(OPEN); notify('🎾 UDST: бронь снова закрыта', e.message.slice(0, 200)); } if (/^UDST закрыл онлайн-бронь/.test(e.message)) log('закрыто у UDST, владелец предупреждён, жду открытия — без тревоги'); return; } /* 18.12: без этой строки руководитель каждый час принимал известное внешнее закрытие за сбой */ /* пока закрыто или таймаут — молчит */
  /* 29.10 владелец получил ночной пуш из-за одного таймаута сайта: проверка оплат (--sync, раз в 30 мин) шумит только после 3 сбоев подряд; бронь (--run/--book) — сразу */
  if (arg.includes('--sync')) { let n = 0; try { n = +fs.readFileSync(FAILS, 'utf8') || 0; } catch (_) {} fs.writeFileSync(FAILS, String(++n)); if (n !== 3) return log('сбой проверки оплат ' + n + ' подряд — без пуша (пуш на 3-м)'); }
  notify(/^UDST закрыл онлайн-бронь/.test(e.message) ? '🎾 UDST: бронь всё ещё закрыта' : '🎾 UDST: агент упал', (arg.includes('--sync') ? 'проверка оплат не проходит 1,5 ч: ' : '') + e.message.slice(0, 200)); }); /* самопроверка владельцу не пушит */
