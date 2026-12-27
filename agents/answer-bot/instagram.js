'use strict';

// Личка Instagram → черновик ответа в Telegram → клиенту уходит только по кнопке «Отправить».
// Опрос вместо вебхука: не нужны nginx и публичный адрес. Без .secrets/instagram.json модуль молчит.
// Файл токена: {"token":"…","expires":<ms>} (Instagram Login, 60 дней; продлеваем сами).
// Проверка без сети: node instagram.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, '../../.secrets'); // git её не видит: здесь токен и переписка клиентов
const TOKEN_FILE = path.join(DIR, 'instagram.json');
const STATE_FILE = path.join(DIR, 'instagram-state.json');
const API = 'https://graph.instagram.com';
const VER = 'v27.0';
const DAY = 86400e3;
const MAX_BYTES = 1000; // предел Meta на одно сообщение, в байтах UTF-8
const HELLO = "Hi! This is AcroGym's assistant 🤖 Our team is here too.";

const T = {
  ru: { from: 'Instagram', draft: 'Готовый ответ', note: 'Для тебя', send: '✅ Отправить', regen: '🔄 Заново', skip: '❌ Не отвечать',
    hint: 'Поправить текст: ответь (Reply) на это сообщение своим вариантом.', sent: '✅ Отправлено', skipped: '❌ Без ответа',
    already: 'Уже обработано', busy: 'Секунду…', late: '⏰ Прошло больше 24 часов — Instagram не даст отправить отсюда. Ответь в самом приложении.',
    answered: 'В чате уже есть новое сообщение — черновик устарел.', err: '⚠️ Не отправилось: ', edited: '✏️ Текст заменён', gap: '⚠️ Точного ответа в базе нет — проверь перед отправкой.',
    partial: '⚠️ Ушла только часть ответа — допиши в приложении. ', token: '⚠️ Instagram: нет доступа к сообщениям, черновики не приходят. Причина: ' },
  en: { from: 'Instagram', draft: 'Suggested reply', note: 'Note for you', send: '✅ Send', regen: '🔄 Redo', skip: '❌ No reply',
    hint: 'To change the text, reply to this message with your version.', sent: '✅ Sent', skipped: '❌ No reply',
    already: 'Already handled', busy: 'One moment…', late: '⏰ More than 24 hours have passed, so Instagram will not let us reply from here. Please answer in the app.',
    answered: 'There is a newer message in the chat, so this draft is out of date.', err: '⚠️ Not sent: ', edited: '✏️ Text replaced', gap: '⚠️ The knowledge base has no exact answer. Please check before sending.',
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

const textOf = m => (m.message || '').trim() || '[attachment: photo, voice, sticker or shared post]';

function buildQuestion(msgs, fresh, me) {
  const past = msgs.slice(fresh.length, fresh.length + 6).reverse()
    .map(m => (isMine(m, me) ? 'AcroGym: ' : 'Client: ') + textOf(m).slice(0, 300));
  return 'A client wrote to the club in INSTAGRAM DIRECT (not WhatsApp). Write the reply to send there: short, no markdown.' +
    (past.length ? '\n\nEarlier in this chat:\n' + past.join('\n') : '') +
    '\n\nNew message(s) from the client:\n' + fresh.map(textOf).join('\n').slice(-1800);
}

function start({ bot, answer, deepAnswer, looksLikeGap, recipients, uiLang, logQA, logger, fetchFn = fetch, tokenFile = TOKEN_FILE, stateFile = STATE_FILE, timer = true }) {
  const state = readJson(stateFile, { since: 0, me: null, seen: {}, drafts: {} });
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

  async function refreshToken() {
    const t = readJson(tokenFile, {});
    if (t.expires && t.expires - Date.now() > 20 * DAY) return;
    if (t.tried && Date.now() - t.tried < DAY) return; // не чаще раза в сутки
    writeJson(tokenFile, { ...t, tried: Date.now() });
    const j = await api(`${API}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(t.token)}`);
    writeJson(tokenFile, { token: j.access_token, expires: Date.now() + j.expires_in * 1000, tried: Date.now() });
    logger.info('instagram: токен продлён');
  }

  const thread = async id => ((await api(`${id}?fields=${encodeURIComponent('messages{id,created_time,from,to,message}')}`)).messages || {}).data || [];

  function render(d, chatId) {
    const t = T[uiLang(chatId)];
    const body = [`📷 ${t.from} · @${d.username || d.user}`, `«${d.question.slice(0, 900)}»`, `— ${t.draft} —`, d.text,
      d.gap ? t.gap : '', d.note ? `💬 ${t.note}: ${d.note.slice(0, 700)}` : '',
      d.status === 'open' ? t.hint : `${t[d.status]}${d.by ? ' · ' + d.by : ''}`].filter(Boolean).join('\n\n');
    const kb = d.status !== 'open' ? [] : [[{ text: t.send, callback_data: 'ig:send:' + d.id }],
      [{ text: t.regen, callback_data: 'ig:regen:' + d.id }, { text: t.skip, callback_data: 'ig:skip:' + d.id }]];
    return [body.slice(0, 4090), { disable_web_page_preview: true, reply_markup: { inline_keyboard: kb } }];
  }

  async function show(d) {
    for (const chatId of recipients) {
      const [body, opts] = render(d, chatId);
      const old = d.posts[chatId];
      try {
        if (old) await bot.editMessageText(body, { chat_id: chatId, message_id: old, ...opts });
        else d.posts[chatId] = (await bot.sendMessage(chatId, body, opts)).message_id;
      } catch (e) { if (!/not modified/.test(e.message)) logger.warn({ e: e.message, chatId }, 'instagram: Telegram'); }
    }
    save();
  }

  async function compose(d) {
    let out = await answer(d.prompt, [], null, 'ru');
    if (looksLikeGap(out)) {
      try { out = await deepAnswer(d.prompt, [], 'ru'); } catch (e) { logger.warn({ e: e.message }, 'instagram: deep answer failed'); }
    }
    const [client, ...note] = out.split(/\n?———\n?/);
    d.text = (d.first ? HELLO + '\n\n' : '') + client.trim();
    d.note = note.join(' ').trim();
    d.gap = looksLikeGap(out);
    logQA('instagram', d.question, out, d.gap);
  }

  async function poll() {
    if (polling || !fs.existsSync(tokenFile)) return;
    polling = true;
    try {
      await refreshToken().catch(e => logger.warn({ e: e.message }, 'instagram: токен не продлился'));
      if (!state.me) { const me = await api('me?fields=user_id,username'); state.me = { id: String(me.user_id), username: me.username }; }
      if (!state.since) { state.since = Date.now(); save(); } // старую переписку не трогаем
      const { data = [] } = await api('me/conversations?platform=instagram&fields=id,updated_time');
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
            question: fresh.map(textOf).join('\n'), prompt: buildQuestion(msgs, fresh, state.me),
            first: !msgs.some(m => isMine(m, state.me)), posts: {}, status: 'open' };
          await compose(d);
          state.drafts[d.id] = d;
          await show(d);
        }
        state.seen[c.id] = c.updated_time;
        save();
        } catch (e) { logger.warn({ e: e.message, code: e.code }, 'instagram: диалог пропущен до следующего круга'); }
      }
      for (const [id, d] of Object.entries(state.drafts)) if (Date.now() - d.at > 7 * DAY) delete state.drafts[id]; // переписку долго не храним
      lastAlert = '';
    } catch (e) {
      logger.warn({ e: e.message, code: e.code }, 'instagram: опрос не прошёл');
      if ((e.code === 190 || e.code === 10 || e.code === 200) && lastAlert !== e.message) { // токен/права — сам не починится
        lastAlert = e.message;
        bot.sendMessage(recipients[0], T[uiLang(recipients[0])].token + e.message).catch(() => {});
      }
    } finally { polling = false; }
  }

  const working = new Set();
  async function onButton(query) {
    const [, act, id] = query.data.split(':');
    const chatId = query.message.chat.id;
    const t = T[uiLang(chatId)];
    const say = (text, alert = false) => bot.answerCallbackQuery(query.id, { text: text.slice(0, 190), show_alert: alert }).catch(() => {});
    const d = state.drafts[id];
    if (!d || d.status !== 'open') return say(t.already);
    if (working.has(id)) return say(t.busy);
    working.add(id);
    try {
      d.by = query.from.first_name || '';
      if (act === 'skip') { d.status = 'skipped'; await show(d); return say(t.skipped); }
      if (act === 'regen') { say(t.busy); await compose(d); return await show(d); }
      if (act !== 'send') return say(t.already);
      if (Date.now() - d.at > DAY) return say(t.late, true);
      const msgs = await thread(d.conv);
      if (!msgs.length || msgs[0].id !== d.last) { d.status = 'answered'; await show(d); return say(t.answered, true); }
      let n = 0;
      try {
        for (const part of chunks(d.text)) {
          await api('me/messages', { method: 'POST', body: JSON.stringify({ recipient: { id: d.user }, message: { text: part } }) });
          n++;
        }
      } catch (e) {
        if (n) { d.status = 'sent'; await show(d); } // повтор кнопкой задвоил бы начало
        await bot.sendMessage(chatId, (n ? t.partial : t.err) + e.message).catch(() => {});
        return say(t.err + e.message, true);
      }
      d.status = 'sent';
      await show(d);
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
    d.text = msg.text.trim(); d.note = ''; d.gap = false;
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
    if (url.includes('/me?')) return ok({ user_id: 'US', username: 'acrogym' });
    if (url.includes('conversations')) return ok({ data: msgs.length ? [{ id: 'conv', updated_time: msgs[0].created_time }] : [] });
    return ok({ messages: { data: msgs } });
  };
  const bot = { sendMessage: async (c, text, opts) => { tg.push({ c, text, opts }); return { message_id: tg.length }; },
    editMessageText: async () => {}, answerCallbackQuery: async (_, x) => { bot.said = x.text; } };
  let asked = '';
  const mk = () => start({ bot, answer: async q => { asked = q; return 'We are in Lagoona.\n———\nбаза'; }, deepAnswer: async () => 'deep', looksLikeGap: () => false, recipients: [1, 2],
    uiLang: c => (c === 1 ? 'ru' : 'en'), logQA() {}, logger: { info() {}, warn() {} }, fetchFn, tokenFile, stateFile, timer: false });
  const ig = mk();
  add('C', 'old', 9e6);
  await ig.poll(); assert.equal(tg.length, 0);                       // без токена молчит
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'x', expires: Date.now() + 50 * DAY }));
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
  fs.rmSync(tmp, { recursive: true });
  console.log('✅ instagram.js: самопроверка пройдена');
})().catch(e => { console.error('❌', e); process.exit(1); });
