'use strict';

// Личка Instagram → ответ уходит клиенту САМ (владелец 27.12: «врубай без моего подтверждения»), в Telegram — копия.
// Человеку на кнопку остаётся: вложение без текста, админ сам ведёт чат, подозрительный текст, больше DAY_CAP ответов в сутки.
// Выключатель — кнопка под карточкой (state.auto).
// Опрос вместо вебхука: не нужны nginx и публичный адрес. Без .secrets/instagram.json модуль молчит.
// Файл токена: {"token":"…"} — системный пользователь приложения AcroGym Direct (Unified login), бессрочный.
// Проверка без сети: node instagram.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const leads = require('./lead');
const { brief, card } = require('./handover');

const DIR = path.join(__dirname, '../../.secrets'); // git её не видит: здесь токен и переписка клиентов
const TOKEN_FILE = path.join(DIR, 'instagram.json');
const STATE_FILE = path.join(DIR, 'instagram-state.json');
const API = 'https://graph.facebook.com';
const VER = 'v27.0';
const DAY = 86400e3;
const MAX_BYTES = 1000; // предел Meta на одно сообщение, в байтах UTF-8
const HUMAN_PAUSE = 2 * 3600e3; // админ писал в чат сам — столько бот не вмешивается
const DAY_CAP = 25;             // автоответов одному человеку в сутки: защита от петли с чужим ботом
const QUIET = 3 * 60e3;         // столько тишины в диалоге — и сводка уходит админам
const HELLO = "Hi! This is AcroGym's assistant 🤖 Our team is here too.";

const T = {
  ru: { from: 'Instagram', draft: 'Готовый ответ', note: 'Для тебя', send: '✅ Отправить', regen: '🔄 Заново', skip: '❌ Не отвечать',
    hint: 'Поправить текст: ответь (Reply) на это сообщение своим вариантом.', sent: '✅ Отправлено', skipped: '❌ Без ответа',
    already: 'Уже обработано', deep: '🔎 Быстрый черновик. Ищу полный ответ в памяти клуба, карточка обновится сама (1–2 минуты).', updated: 'Текст обновился. Проверь его и нажми ещё раз.', busy: 'Секунду…', late: '⏰ Прошло больше 24 часов — Instagram не даст отправить отсюда. Ответь в самом приложении.',
    answered: 'В чате уже есть новое сообщение — черновик устарел.', err: '⚠️ Не отправилось: ', edited: '✏️ Текст заменён', gap: '⚠️ Точного ответа в базе нет — проверь перед отправкой.',
    lead: '📝 Заявка передана админам: ', leadErr: '⚠️ Заявка админам не ушла, свяжитесь сами: ', leadBad: '⚠️ Телефон для заявки не нашёлся в сообщениях клиента, проверьте сами: ',
    auto: 'бот сам', autoOn: '▶️ Включить автоответ', autoOff: '⏸ Выключить автоответ', nowOn: 'Автоответ включён: бот отвечает сам.', nowOff: 'Автоответ выключен: ответы только по кнопке.',
    follow: '⚠️ Клиент ждёт ответа человека: бот написал, что команда уточнит.',
    hold: { attachment: '✋ Сам не отправил: клиент прислал вложение, бот его не видит.', human: '✋ Сам не отправил: в этом чате недавно отвечал человек.', cap: '✋ Сам не отправил: слишком много сообщений за сутки.', check: '✋ Сам не отправил: текст не прошёл проверку, посмотри его.', error: '✋ Сам не отправил: ошибка отправки. Проверь чат и нажми кнопку.' },
    partial: '⚠️ Ушла только часть ответа — допиши в приложении. ', token: '⚠️ Instagram: нет доступа к сообщениям, черновики не приходят. Причина: ' },
  en: { from: 'Instagram', draft: 'Suggested reply', note: 'Note for you', send: '✅ Send', regen: '🔄 Redo', skip: '❌ No reply',
    hint: 'To change the text, reply to this message with your version.', sent: '✅ Sent', skipped: '❌ No reply',
    already: 'Already handled', deep: '🔎 Quick draft. Searching the club memory for the full answer, this card will update by itself (1–2 minutes).', updated: 'The text has changed. Please check it and press again.', busy: 'One moment…', late: '⏰ More than 24 hours have passed, so Instagram will not let us reply from here. Please answer in the app.',
    answered: 'There is a newer message in the chat, so this draft is out of date.', err: '⚠️ Not sent: ', edited: '✏️ Text replaced', gap: '⚠️ The knowledge base has no exact answer. Please check before sending.',
    lead: '📝 Request sent to admins: ', leadErr: '⚠️ The request did not reach the admins, please contact the client: ', leadBad: '⚠️ The phone number was not found in the client messages, please check: ',
    auto: 'bot', autoOn: '▶️ Turn auto-reply on', autoOff: '⏸ Turn auto-reply off', nowOn: 'Auto-reply is on: the bot answers by itself.', nowOff: 'Auto-reply is off: replies go out only by button.',
    follow: '⚠️ The client is waiting for a person: the bot said the team will check.',
    hold: { attachment: '✋ Not sent automatically: the client sent an attachment the bot cannot see.', human: '✋ Not sent automatically: a person replied in this chat recently.', cap: '✋ Not sent automatically: too many messages in one day.', check: '✋ Not sent automatically: the text did not pass the check, please read it.', error: '✋ Not sent automatically: sending failed. Check the chat, then press the button.' },
    partial: '⚠️ Only part of the reply was sent. Please finish it in the app. ', token: '⚠️ Instagram: no access to messages, so drafts are not coming. Reason: ' },
};

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return d; throw e; } };
const writeJson = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };

/** Режем по абзацам/словам так, чтобы каждая часть влезла в лимит байт. */
function chunks(text, max = MAX_BYTES) {
  const out = [];
  let cur = '';
  for (let piece of String(text).trim().split(/(\n+|(?<=\s))/)) {
    while (Buffer.byteLength(piece) > max) { // слово длиннее лимита
      if (cur.trim()) { out.push(cur.trim()); cur = ''; }
      let n = 0, head = '';
      for (const ch of piece) { n += Buffer.byteLength(ch); if (n > max) break; head += ch; }
      out.push(head); piece = piece.slice(head.length);
    }
    if (Buffer.byteLength(cur + piece) > max) { out.push(cur.trim()); cur = ''; }
    cur += piece;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

// Сверяем и id, и имя: если Meta отдаст другой вид id, свои же сообщения не примем за клиентские.
const isMine = (m, me) => !!m.from && (String(m.from.id) === me.id || (!!me.username && m.from.username === me.username));

/** Что ждёт ответа: сообщения клиента после нашего последнего. msgs — от новых к старым. */
function pending(msgs, me) {
  const fresh = [];
  for (const m of msgs) { if (isMine(m, me)) break; fresh.unshift(m); }
  return fresh;
}

const ATTACH = '[attachment: photo, voice, sticker or shared post]';
const textOf = m => (m.message || '').trim() || ATTACH;
const squash = s => String(s).replace(/\s+/g, ' ').trim();

function buildQuestion(msgs, fresh, me) {
  const past = msgs.slice(fresh.length, fresh.length + 10).reverse()
    .map(m => (isMine(m, me) ? 'AcroGym: ' : 'Client: ') + textOf(m).slice(0, 300));
  return 'A client wrote to the club in INSTAGRAM DIRECT (not WhatsApp). Write the reply to send there: short, no markdown.' +
    (past.length ? '\n\nEarlier in this chat:\n' + past.join('\n') : '') +
    '\n\nIf you send the client to WhatsApp, also ask them to mention their Instagram name there, so the team can find this chat.' +
    '\n\nNew message(s) from the client:\n' + fresh.map(textOf).join('\n').slice(-1800);
}

function start({ bot, answer, deepAnswer, looksLikeGap, recipients, uiLang, logQA, logger, sendLead = leads.sendLead, safeToSend = async () => true, generate, tellAdmins, fetchFn = fetch, tokenFile = TOKEN_FILE, stateFile = STATE_FILE, timer = true }) {
  const state = readJson(stateFile, { since: 0, me: null, seen: {}, drafts: {} });
  state.leads = state.leads || {}; // диалог:телефон → когда передали админам
  if (state.auto === undefined) state.auto = true;
  state.due = state.due || {};     // диалог → ждёт сводки для админов
  state.briefs = state.briefs || {}; // диалог → последняя сводка
  state.own = state.own || []; // что отправили мы: так отличаем ответ бота от ответа человека в приложении
  const save = () => writeJson(stateFile, state);
  let polling = false;
  let lastAlert = '';

  async function api(url, opts = {}) {
    const { token } = readJson(tokenFile, {});
    const r = await fetchFn(url.startsWith('http') ? url : `${API}/${VER}/${url}`, {
      ...opts, signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) { const e = new Error((j.error && j.error.message) || 'HTTP ' + r.status); e.code = j.error && j.error.code; throw e; }
    return j;
  }

  const thread = async id => ((await api(`${id}?fields=${encodeURIComponent('messages{id,created_time,from,to,message}')}`)).messages || {}).data || [];

  const working = new Set(), deepening = new Set();
  function render(d, chatId) {
    const t = T[uiLang(chatId)];
    const body = [`📷 ${t.from} · @${d.username || d.user}`, `«${d.question.slice(0, 900)}»`, `— ${t.draft} —`, d.text,
      deepening.has(d.id) ? t.deep : d.gap ? t.gap : '', d.note ? `💬 ${t.note}: ${d.note.slice(0, 700)}` : '',
      d.lead ? t[d.lead.st] + [d.lead.name, d.lead.phone, d.lead.child_age].filter(Boolean).join(', ') : '',
      d.hold && d.status === 'open' ? t.hold[d.hold] : '', d.follow ? t.follow : '',
      d.status === 'open' ? t.hint : `${t[d.status]}${d.by ? ' · ' + (d.by === 'auto' ? t.auto : d.by) : ''}`].filter(Boolean).join('\n\n');
    const kb = d.status !== 'open' ? [] : [[{ text: t.send, callback_data: `ig:send:${d.id}:${d.v || 0}` }],
      [{ text: t.regen, callback_data: 'ig:regen:' + d.id }, { text: t.skip, callback_data: 'ig:skip:' + d.id }]];
    kb.push([{ text: state.auto ? t.autoOff : t.autoOn, callback_data: `ig:auto:${state.auto ? 0 : 1}` }]);
    return [body.slice(0, 4090), { disable_web_page_preview: true, reply_markup: { inline_keyboard: kb } }];
  }

  async function show(d) {
    for (const chatId of recipients) {
      const [body, opts] = render(d, chatId);
      const old = d.posts[chatId];
      try {
        if (old) await bot.editMessageText(body, { chat_id: chatId, message_id: old, ...opts });
        else d.posts[chatId] = (await bot.sendMessage(chatId, body, { ...opts, disable_notification: d.by === 'auto' && !d.follow })).message_id;
      } catch (e) { if (!/not modified/.test(e.message)) logger.warn({ e: e.message, chatId }, 'instagram: Telegram'); }
    }
    save();
  }

  async function compose(d) {
    await put(d, await answer(d.prompt, [], null, 'ru'));
    if (d.gap) deepening.add(d.id);
  }

  /** Сомнение → полный ответ в ту же карточку. Отправленное и правленное человеком не трогаем. */
  async function deepen(d, auto = false) {
    if (!deepening.has(d.id)) return;
    const v = d.v;
    let out = '';
    try { out = await deepAnswer(d.prompt, [], 'ru'); } catch (e) { logger.warn({ e: e.message }, 'instagram: deep answer failed'); }
    deepening.delete(d.id);
    if (d.status !== 'open' || d.v !== v || working.has(d.id)) return;
    if (out) await put(d, out);
    if (auto) await autoSend(d, !!out);
    await show(d);
    if (d.follow || d.hold) for (const c of recipients) { // правка карточки не звенит — зовём человека отдельно
      await bot.sendMessage(c, d.follow ? T[uiLang(c)].follow : T[uiLang(c)].hold[d.hold], { reply_to_message_id: d.posts[c] }).catch(() => {});
    }
  }

  /** Отправка клиенту. sent — ушло, partial — ушла часть, answered — в чате уже новее, late — окно 24 ч. */
  async function deliver(d) {
    if (Date.now() - d.at > DAY) return { st: 'late' };
    const msgs = await thread(d.conv);
    if (!msgs.length || msgs[0].id !== d.last) { d.status = 'answered'; return { st: 'answered' }; }
    let n = 0;
    try {
      for (const part of chunks(d.text)) {
        await api(`${state.me.id}/messages`, { method: 'POST', body: JSON.stringify({ recipient: { id: d.user }, message: { text: part } }) });
        state.own = [...state.own, d.conv + ':' + squash(part)].slice(-500);
        n++;
      }
    } catch (e) {
      if (n) d.status = 'sent'; // повтор задвоил бы начало
      return { st: n ? 'partial' : 'err', e };
    }
    d.status = 'sent';
    return { st: 'sent' };
  }

  /** Почему отвечать должен человек (или '' — бот может сам). */
  function holdReason(d, msgs, fresh) {
    if (fresh.every(m => textOf(m) === ATTACH)) return 'attachment';
    const mine = msgs.find(m => isMine(m, state.me));
    if (mine && Date.now() - Date.parse(mine.created_time) < HUMAN_PAUSE && !state.own.includes(d.conv + ':' + squash(mine.message || ''))) return 'human';
    if (Object.values(state.drafts).filter(o => o.conv === d.conv && o.by === 'auto' && Date.now() - o.at < DAY).length >= DAY_CAP) return 'cap';
    return '';
  }

  async function autoSend(d, deep = false) {
    if (!state.auto || d.hold || d.status !== 'open' || working.has(d.id)) return;
    working.add(d.id);
    try {
      if (!await safeToSend(d.prompt, d.text, deep)) { d.hold = 'check'; return; }
      if (!state.auto) return; // выключили, пока проверяли
      const { st, e } = await deliver(d);
      if (st === 'sent' || st === 'partial') { d.by = 'auto'; d.follow = d.gap; }
      if (st === 'partial') for (const c of recipients) await bot.sendMessage(c, T[uiLang(c)].partial + e.message).catch(() => {});
      if (st === 'err') { d.hold = 'error'; logger.error({ e: e.message, code: e.code }, 'instagram: автоответ не ушёл'); }
      else logger.info({ conv: d.conv, st, deep }, 'instagram: автоответ');
    } catch (e) { d.hold = 'error'; logger.error({ e: e.message }, 'instagram: автоответ не ушёл'); }
    finally { working.delete(d.id); }
  }

  async function put(d, raw) {
    const { text: out, lead } = leads.takeLead(raw);
    const [client, ...note] = out.split(/\n?———\n?/);
    d.text = (d.first ? HELLO + '\n\n' : '') + client.trim();
    d.note = note.join(' ').trim();
    d.gap = looksLikeGap(out);
    d.v = (d.v || 0) + 1; // версия текста: кнопка от старой версии не отправит новую
    logQA('instagram', d.question, out, d.gap);
    if (lead) await passLead(d, lead);
  }

  /** Клиент дал данные для записи → приёмник формы сайта, один раз на диалог и телефон. */
  async function passLead(d, lead) {
    const key = d.conv + ':' + lead.phone;
    let st = 'lead';
    if (!leads.phoneFrom(lead, d.said || [])) st = 'leadBad';
    else if (!state.leads[key]) {
      state.leads[key] = Date.now(); // до отправки: параллельный полный ответ не создаст вторую
      try { await sendLead(lead, 'instagram'); logger.info({ conv: d.conv }, 'instagram: заявка передана'); }
      catch (e) { delete state.leads[key]; st = 'leadErr'; logger.error({ e: e.message }, 'instagram: заявка не ушла'); }
      save();
    }
    d.lead = { ...lead, st };
  }

  /** Диалог затих → админам сводка: кто, чего хочет, что бот уже сказал. Одна на разговор, дальше только новое. */
  let briefing = false;
  async function handover() {
    if (!tellAdmins || briefing) return;
    briefing = true;
    try {
    for (const [conv, due] of Object.entries(state.due)) {
      if (Date.now() - due.at < QUIET) continue;
      try {
        const lines = (await thread(conv)).reverse().map(m => (!isMine(m, state.me) ? 'Client: ' : state.own.includes(conv + ':' + squash(m.message || '')) ? 'Bot: ' : 'Admin: ') + textOf(m).slice(0, 600));
        const prev = (state.briefs[conv] || {}).text;
        const text = await brief({ lines, must: due.must, prev, generate });
        if (text) {
          const lead = Object.values(state.drafts).filter(o => o.conv === conv && o.lead && o.lead.st !== 'leadBad').at(-1);
          const got = await tellAdmins(card({ ...due, phone: lead && lead.lead.phone, text, update: !!prev }));
          if (!got || !got.length) throw new Error('сводка никому не дошла');
          state.briefs[conv] = { at: Date.now(), text };
          logger.info({ conv, update: !!prev }, 'instagram: сводка админам');
        }
        if (state.due[conv] === due) delete state.due[conv]; // пока писали, клиент мог написать ещё
        save();
      } catch (e) {
        due.tries = (due.tries || 0) + 1;
        if (due.tries >= 5 && state.due[conv] === due) delete state.due[conv]; // не жжём подписку без конца
        logger[due.tries >= 5 ? 'error' : 'warn']({ e: e.message, conv, tries: due.tries }, 'instagram: сводка админам не ушла');
        save();
      }
    }
    } finally { briefing = false; }
  }

  async function poll() {
    if (polling || !fs.existsSync(tokenFile)) return;
    polling = true;
    try {
      if (!state.me) {
        const me = ((await api('me/assigned_instagram_accounts?fields=id,username')).data || [])[0];
        if (!me) throw new Error('токену не выдан аккаунт Instagram');
        state.me = { id: String(me.id), username: me.username };
      }
      if (!state.since) { state.since = Date.now(); save(); } // старую переписку не трогаем
      const { data = [] } = await api(`${state.me.id}/conversations?platform=instagram&fields=id,updated_time`);
      for (const c of data) {
        const upd = Date.parse(c.updated_time);
        if (upd < state.since || state.seen[c.id] === c.updated_time) continue;
        try { // сбой на одном диалоге не держит остальные; повторим на следующем круге
        const msgs = await thread(c.id);
        const fresh = pending(msgs, state.me).filter(m => Date.parse(m.created_time) >= state.since);
        for (const o of Object.values(state.drafts)) { // клиент дописал или человек ответил в приложении
          if (o.conv === c.id && o.status === 'open' && (!fresh.length || o.last !== fresh.at(-1).id)) { o.status = 'answered'; await show(o); }
        }
        if (fresh.length && !Object.values(state.drafts).some(o => o.conv === c.id && o.last === fresh.at(-1).id)) {
          const last = fresh.at(-1);
          const d = { id: crypto.randomBytes(6).toString('hex'), conv: c.id, last: last.id, at: Date.parse(last.created_time), user: last.from.id, username: last.from.username,
            question: fresh.map(textOf).join('\n'), prompt: buildQuestion(msgs, fresh, state.me), said: msgs.filter(m => !isMine(m, state.me)).map(m => m.message || ''),
            first: !msgs.some(m => isMine(m, state.me)), posts: {}, status: 'open' };
          d.hold = state.auto ? holdReason(d, msgs, fresh) : '';
          await compose(d);
          state.drafts[d.id] = d;
          if (!deepening.has(d.id)) await autoSend(d); // сомнение — сначала полный ответ, отправит deepen
          await show(d);
          deepen(d, true).catch(e => logger.warn({ e: e.message }, 'instagram: deepen')).then(() => {
            const must = !!(d.follow || d.lead || (d.hold && d.hold !== 'human') || (state.due[c.id] || {}).must);
            state.due[c.id] = { at: Date.now(), must, user: d.user, username: d.username };
            save();
          });
        }
        state.seen[c.id] = c.updated_time;
        save();
        } catch (e) { logger.warn({ e: e.message, code: e.code }, 'instagram: диалог пропущен до следующего круга'); }
      }
      for (const [id, d] of Object.entries(state.drafts)) if (Date.now() - d.at > 7 * DAY) delete state.drafts[id]; // переписку долго не храним
      for (const [k, at] of Object.entries(state.leads)) if (Date.now() - at > 30 * DAY) delete state.leads[k];
      for (const [k, b] of Object.entries(state.briefs)) if (Date.now() - b.at > 30 * DAY) delete state.briefs[k];
      handover().catch(e => logger.warn({ e: e.message }, 'instagram: сводка админам')); // не ждём: ответы клиентам важнее
      lastAlert = '';
    } catch (e) {
      logger.warn({ e: e.message, code: e.code }, 'instagram: опрос не прошёл');
      if ((e.code === 190 || e.code === 10 || e.code === 200) && lastAlert !== e.message) { // токен/права — сам не починится
        lastAlert = e.message;
        bot.sendMessage(recipients[0], T[uiLang(recipients[0])].token + e.message).catch(() => {});
      }
    } finally { polling = false; }
  }

  async function onButton(query) {
    const [, act, id, v] = query.data.split(':');
    const chatId = query.message.chat.id;
    const t = T[uiLang(chatId)];
    const say = (text, alert = false) => bot.answerCallbackQuery(query.id, { text: text.slice(0, 190), show_alert: alert }).catch(() => {});
    if (act === 'auto') {
      state.auto = id === '1'; save();
      logger.info({ auto: state.auto, by: query.from.first_name }, 'instagram: переключён автоответ');
      const kb = (query.message.reply_markup || {}).inline_keyboard;
      if (kb) await bot.editMessageReplyMarkup({ inline_keyboard: [...kb.slice(0, -1), [{ text: state.auto ? t.autoOff : t.autoOn, callback_data: `ig:auto:${state.auto ? 0 : 1}` }]] },
        { chat_id: chatId, message_id: query.message.message_id }).catch(() => {});
      return say(state.auto ? t.nowOn : t.nowOff, true);
    }
    const d = state.drafts[id];
    if (!d || d.status !== 'open') return say(t.already);
    if (working.has(id)) return say(t.busy);
    working.add(id);
    try {
      d.by = query.from.first_name || '';
      if (act === 'skip') { d.status = 'skipped'; await show(d); return say(t.skipped); }
      if (act === 'regen') { say(t.busy); await compose(d); await show(d); working.delete(id); return void deepen(d).catch(() => {}); }
      if (act !== 'send') return say(t.already);
      if (v !== undefined && +v !== (d.v || 0)) return say(t.updated, true);
      const { st, e } = await deliver(d);
      if (st === 'late') return say(t.late, true);
      if (st !== 'err') await show(d);
      if (st === 'answered') return say(t.answered, true);
      if (e) {
        await bot.sendMessage(chatId, (st === 'partial' ? t.partial : t.err) + e.message).catch(() => {});
        return say(t.err + e.message, true);
      }
      say(t.sent);
    } catch (e) {
      logger.warn({ e: e.message }, 'instagram: кнопка');
      say(t.err + e.message, true);
    } finally { working.delete(id); }
  }

  /** Reply на черновик = свой текст. true — сообщение обработано. */
  async function onReply(msg) {
    const to = msg.reply_to_message && msg.reply_to_message.message_id;
    const d = to && msg.text && Object.values(state.drafts).find(x => x.posts[msg.chat.id] === to);
    if (!d) return false;
    const t = T[uiLang(msg.chat.id)];
    if (d.status !== 'open') { await bot.sendMessage(msg.chat.id, t.already); return true; }
    d.text = msg.text.trim(); d.note = ''; d.gap = false; d.v = (d.v || 0) + 1; deepening.delete(d.id);
    await show(d);
    await bot.sendMessage(msg.chat.id, t.edited, { reply_to_message_id: to }).catch(() => {});
    return true;
  }

  if (timer) setInterval(poll, 45000);
  return { poll, onButton, onReply, state };
}

module.exports = { start };

if (require.main === module) (async () => {
  const assert = require('assert');
  const long = 'Привет, это длинный ответ. '.repeat(120) + 'x'.repeat(1500);
  assert(chunks(long).every(c => Buffer.byteLength(c) <= MAX_BYTES));
  assert.equal(chunks(long).join('').replace(/\s/g, ''), long.replace(/\s/g, ''));
  assert.deepEqual(chunks('a\n\nb'), ['a\n\nb']);

  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ig-'));
  const tokenFile = path.join(tmp, 't.json'), stateFile = path.join(tmp, 's.json');
  const calls = [], tg = [];
  let msgs = [], mid = 0, sendFails = false;
  const add = (from, message, ago = 0) => msgs.unshift({ id: 'm' + (++mid), created_time: new Date(Date.now() - ago + mid).toISOString(), from: { id: from, username: from === 'C' ? 'mum' : 'acrogym' }, message });
  const fetchFn = async (url, o) => {
    const ok = j => ({ ok: true, json: async () => j });
    if (o.method === 'POST') {
      if (sendFails) return { ok: false, status: 400, json: async () => ({ error: { message: 'nope', code: 1 } }) };
      calls.push(JSON.parse(o.body)); add('US', JSON.parse(o.body).message.text); return ok({});
    }
    if (url.includes('/me/assigned_instagram_accounts?')) return ok({ data: [{ id: 'US', username: 'acrogym' }] });
    if (url.includes('conversations')) return ok({ data: msgs.length ? [{ id: 'conv', updated_time: msgs[0].created_time }] : [] });
    return ok({ messages: { data: msgs } });
  };
  const bot = { sendMessage: async (c, text, opts) => { tg.push({ c, text, opts }); return { message_id: tg.length }; },
    editMessageText: async () => {}, answerCallbackQuery: async (_, x) => { bot.said = x.text; } };
  let asked = '', safe = true, gap = false, gate = null, tail = '', leadFails = false;
  const sent = [], told = []; let summary = 'NONE';
  const mk = () => start({ bot, answer: async q => { asked = q; return 'We are in Lagoona.\n———\nбаза' + tail; }, deepAnswer: async () => { await gate; return 'deep'; }, looksLikeGap: a => gap && a !== 'deep', recipients: [1, 2],
    uiLang: c => (c === 1 ? 'ru' : 'en'), logQA() {}, logger: { info() {}, warn() {}, error() {} }, fetchFn, tokenFile, stateFile, timer: false, safeToSend: async () => safe,
    generate: async () => summary, tellAdmins: async t => { told.push(t); return [1]; },
    sendLead: async (l, src) => { if (leadFails) throw new Error('down'); sent.push([l.phone, src]); } });
  const ig = mk();
  assert.equal(ig.state.auto, true); ig.state.auto = false;          // сначала режим «по кнопке»
  add('C', 'old', 9e6);
  await ig.poll(); assert.equal(tg.length, 0);                       // без токена молчит
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'x' }));
  await ig.poll(); assert.equal(tg.length, 0);                       // старая переписка не трогается
  add('C', 'Where are you?', -5);
  await ig.poll(); await ig.poll();
  assert.equal(tg.length, 2); assert.equal(calls.length, 0);         // один черновик двоим, клиенту — ничего
  assert(asked.includes('Where are you?') && tg[0].text.includes(HELLO));
  const press = (i, act) => ig.onButton({ id: 1, data: `ig:${act}:` + Object.keys(i.state.drafts).at(-1), from: { first_name: 'K' }, message: { chat: { id: 1 } } });
  assert(await ig.onReply({ text: 'Свой текст', chat: { id: 1 }, reply_to_message: { message_id: 1 } }));
  sendFails = true; await press(ig, 'send'); assert.equal(calls.length, 0); sendFails = false; // ошибка → можно нажать ещё раз
  await Promise.all([press(ig, 'send'), press(ig, 'send')]);
  assert.deepEqual(calls, [{ recipient: { id: 'C' }, message: { text: 'Свой текст' } }]); // двойное нажатие — одна отправка
  await press(ig, 'send'); assert.equal(calls.length, 1);
  add('C', 'Price?'); await ig.poll(); add('US', 'answered by hand');
  await press(ig, 'send'); assert.equal(calls.length, 1);            // человек уже ответил — не дублируем
  add('C', 'Thanks'); await ig.poll();
  Object.values(ig.state.drafts).at(-1).at -= 2 * DAY;
  await press(ig, 'send'); assert.equal(calls.length, 1);            // окно 24 часа
  assert.equal(Object.keys(mk().state.drafts).length, 3);            // переживает рестарт
  // сомнение: сначала черновик, потом полный ответ в ту же карточку; ручная правка важнее
  const tick = () => new Promise(r => setTimeout(r, 20));
  for (const edit of [false, true]) {
    let open; gap = true; gate = new Promise(r => { open = r; });
    add('C', 'Hard one ' + edit); await ig.poll();
    const d = Object.values(ig.state.drafts).at(-1), v = d.v;
    assert(d.text.includes('Lagoona') && tg.at(-1).text.includes('Quick draft'));
    if (edit) await ig.onReply({ text: 'Моё', chat: { id: 1 }, reply_to_message: { message_id: d.posts[1] } });
    open(); await tick();
    assert.equal(d.text, edit ? 'Моё' : 'deep');
    const n = calls.length;
    await ig.onButton({ id: 1, data: `ig:send:${d.id}:${v}`, from: {}, message: { chat: { id: 1 } } });
    assert.equal(calls.length, n);                                   // кнопка от старого текста новый не отправит
    await ig.onButton({ id: 1, data: `ig:send:${d.id}:${d.v}`, from: {}, message: { chat: { id: 1 } } });
    assert.equal(calls.at(-1).message.text, d.text); assert.equal(calls.length, n + 1);
  }
  // запись: заявка один раз, сбой повторяется кнопкой, чужой телефон не уходит, клиенту служебной строки не видно
  gap = false; tail = '\nLEAD: {"name":"Sara","phone":"5551 2345","child_age":"6"}';
  add('C', 'Sara, 6 years'); await ig.poll();
  assert.equal(sent.length, 0); assert(tg.at(-1).text.includes('not found'));
  leadFails = true; add('C', 'my number 55512345'); await ig.poll();
  assert(tg.at(-1).text.includes('did not reach')); leadFails = false;
  await press(ig, 'regen'); await press(ig, 'regen');
  assert.deepEqual(sent, [['97455512345', 'instagram']]);
  const booked = Object.values(ig.state.drafts).at(-1);
  assert.equal(booked.lead.st, 'lead'); assert(!/LEAD/.test(booked.text + booked.note));
  // автоответ: уходит сам; человек в чате, вложение, непройденная проверка и выключатель — оставляют кнопку
  tail = ''; add('US', 'reset', 3 * 3600e3); msgs = msgs.slice(0, 1);
  const flip = v => ig.onButton({ id: 1, data: 'ig:auto:' + v, from: {}, message: { chat: { id: 1 }, message_id: 1 } });
  const last = () => Object.values(ig.state.drafts).at(-1);
  const wrote = async text => { const n = calls.length; add('C', text); await ig.poll(); await tick(); return calls.length - n; };
  await flip(1);
  assert.equal(await wrote('Hi there'), 1); assert.equal(last().by, 'auto'); assert(tg.at(-1).opts.disable_notification);
  assert.equal(await wrote('And price?'), 1);                        // свой прошлый ответ за человека не принимаем
  await ig.poll(); assert.equal(last().status, 'sent');              // повторный опрос второй раз не шлёт
  gap = true; gate = null;
  assert.equal(await wrote('Hard'), 1); assert.equal(calls.at(-1).message.text, 'deep'); // при сомнении — только полный ответ
  gap = false; safe = false; assert.equal(await wrote('Odd'), 0); assert.equal(last().hold, 'check'); safe = true; await press(ig, 'send');
  assert.equal(await wrote(''), 0); assert.equal(last().hold, 'attachment');
  sendFails = true; assert.equal(await wrote('Err'), 0); assert.equal(last().hold, 'error'); sendFails = false;
  await press(ig, 'send'); assert.equal(last().status, 'sent');
  add('US', 'by hand'); assert.equal(await wrote('Thanks!'), 0); assert.equal(last().hold, 'human');
  msgs = msgs.filter(m => m.message !== 'by hand');
  // сводка админам: ждёт тишины, приходит один раз, при новом — как обновление, простой вопрос не тревожит
  const quiet = async () => { for (const x of Object.values(ig.state.due)) x.at -= QUIET; await ig.poll(); await tick(); };
  await quiet(); told.length = 0; ig.state.briefs = {};
  await wrote('Where?'); await quiet(); assert.equal(told.length, 0);
  summary = 'Client: Sara'; gap = true; await wrote('Can a lady coach me?'); await ig.poll(); assert.equal(told.length, 0);
  await quiet(); await quiet(); assert.equal(told.length, 1); assert(told[0].includes('over to you') && told[0].includes('wa.me/97455512345'));
  summary = 'SAME'; await wrote('ok'); await quiet(); assert.equal(told.length, 1);
  summary = 'Wants: evening'; await wrote('evening please'); await quiet(); assert.equal(told.length, 2); assert(told[1].includes('update')); gap = false;
  await flip(0); assert.equal(await wrote('Off?'), 0); assert.equal(mk().state.auto, false); // выключатель переживает рестарт
  fs.rmSync(tmp, { recursive: true });
  console.log('✅ instagram.js: самопроверка пройдена');
})().catch(e => { console.error('❌', e); process.exit(1); });
