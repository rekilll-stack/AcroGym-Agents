'use strict';

// AcroGym Answer Bot — «суфлёр Кристины» v2.
// v2 (ночь 12.08): память диалога, обучение новым фактам с подтверждением
// владельца, журнал пробелов (/gaps), горячая перезагрузка базы знаний,
// советы Кристине в русской пометке.
// LLM — ТОЛЬКО подписочный шим (llm.js, $0), метёный API не трогаем.

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');
const cron = require('node-cron');
const { buildAnswerPrompt, buildFactPrompt, buildReviewPrompt, KB_PATH } = require('./prompts');
const { answer: engineAnswer, deepAnswer, looksLikeGap, generateText, safeToSend } = require('./engine');
const { refreshLoad, watchChanges } = require('./load');
const { takeLead, sendLead, card, parseCard } = require('./lead');
const { TEMPLATES } = require('./templates');
const { createLogger } = require('../../shared/logger');
const { writeHeartbeat } = require('../../shared/heartbeat');
const { getPreferredLanguage, setPreferredLanguage } = require('../../shared/preferences');

const logger = createLogger('answer-bot');

const TOKEN = process.env.ANSWER_BOT_TOKEN;
const OWNER_ID = parseInt(process.env.ANSWER_BOT_OWNER_ID || '216299177', 10);
const ALLOWED = String(process.env.ANSWER_BOT_CHAT_IDS || '216299177,572259729,8840043628')
  .split(',').map(s => parseInt(s.trim(), 10)).filter(Boolean);

const DATA_DIR = path.join(__dirname, '../../data');
const HISTORY_PATH = path.join(DATA_DIR, 'answer-bot-history.json');
const LOG_PATH = path.join(DATA_DIR, 'answer-bot-log.jsonl');
const HISTORY_TURNS = 8; // последних пар «вопрос-ответ» на чат

if (!TOKEN) {
  logger.error('ANSWER_BOT_TOKEN не задан в .env');
  process.exit(1);
}

// ── Память диалога (переживает рестарты) ─────────────────────
let history = {};
try { history = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8')); } catch (_) {}
let _saveTimer = null;
function saveHistorySoon() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try { fs.writeFileSync(HISTORY_PATH, JSON.stringify(history)); } catch (e) { logger.warn({ e: e.message }, 'history save failed'); }
  }, 1500);
}
function pushHistory(chatId, role, text) {
  if (role === 'assistant') text = takeLead(text).text;
  const key = String(chatId);
  // Последний вопрос храним отдельно: длинные ответы вытесняют его из
  // истории (кап 8000 символов), а кнопкам 🔄/✂️ он нужен всегда.
  if (role === 'user' && !String(text).startsWith('[скриншот')) {
    (history._lastQ = history._lastQ || {})[key] = String(text).slice(0, 1500);
  }
  // Последний ответ тоже храним отдельно: кнопки 🔄/✂️ ПЕРЕДЕЛЫВАЮТ его,
  // а не отвечают на вопрос заново (16.08: повторный ответ вслепую дал «Yes,
  // price per child» — бред без контекста).
  if (role === 'assistant') {
    (history._lastA = history._lastA || {})[key] = String(text).slice(0, 3000);
  }
  history[key] = history[key] || [];
  history[key].push({ role, text: String(text).slice(0, 1500) });
  if (history[key].length > HISTORY_TURNS * 2) history[key] = history[key].slice(-HISTORY_TURNS * 2);
  // sanity: суммарный объём истории чата ≤ 8000 символов
  while (history[key].reduce((n, h) => n + h.text.length, 0) > 8000 && history[key].length > 2) history[key].shift();
  saveHistorySoon();
}

// ── Журнал вопросов и пробелов ───────────────────────────────
function logQA(chatId, q, a, gap) {
  try {
    fs.appendFileSync(LOG_PATH, JSON.stringify({ ts: new Date().toISOString(), chatId, q: q.slice(0, 500), a: a.slice(0, 500), gap }) + '\n');
  } catch (_) {}
}
function readGaps(limit = 15) {
  try {
    const lines = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n');
    return lines.map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(x => x && x.gap).slice(-limit);
  } catch { return []; }
}

// ── Обучение: «запомни: …» → превью → подтверждение владельца ─
const pendingFacts = new Map(); // messageId → { fact, proposedBy }
function appendFact(factLines) {
  try { fs.copyFileSync(KB_PATH, KB_PATH + '.bak'); } catch (_) {}
  let kb = fs.readFileSync(KB_PATH, 'utf8');
  const header = '## Learned facts (approved by owner)';
  if (!kb.includes(header)) kb += `\n${header}\n`;
  kb += `\n${factLines.trim()}\n`;
  fs.writeFileSync(KB_PATH, kb); // prompts.js перечитает по mtime
}

// Интерфейс RU/EN на выбор (общая таблица предпочтений с остальными ботами).
function uiLang(chatId) { return getPreferredLanguage(chatId) === 'en' ? 'en' : 'ru'; }

const STR = {
  ru: {
    thinking: '⏳ Думаю над прошлым вопросом — этот отвечу следом.',
    deep: '🔎 Выше — быстрый черновик, клиенту пока не отправляй: ищу полный ответ в памяти клуба и документах (обычно 1–2 минуты)…',
    deepFail: '⚠️ Полнее ответить не получилось: черновик выше в силе, спорное уточни у Кирилла.',
    tooShort: 'Напиши вопрос словами или перешли сообщение клиента — отвечу 🤸',
    forgot: '🧹 Диалог забыт, начинаем с чистого листа.',
    tplPick: '📎 Готовые тексты — жми, пришлю для копирования:',
    tplCopy: '📋 Жми «Copy» над текстом — и вставляй в WhatsApp',
    noGaps: '👍 Пробелов не накопилось — на всё отвечал по базе.',
    gapsHead: '❓ Вопросы, где мне не хватило базы знаний:',
    kbEmpty: '📚 Выученных фактов пока нет — учите через «запомни: …»',
    kbHead: '📚 Чему я научился (сверх базовой базы):',
    genErr: '⚠️ Не получилось сгенерировать ответ. Попробуй ещё раз через минуту; если повторится — скажи Кириллу.',
    onlyText: '🎙 Голосовые и файлы пока не понимаю — пришли текст или скриншот переписки.',
    shotErr: '⚠️ Не смог прочитать скриншот, попробуй ещё раз или перешли текстом.',
    askSent: '📨 Отправил Кириллу',
    langSet: '🌐 Язык интерфейса: русский',
    btnRegen: '🔄 Другой вариант', btnShorter: '✂️ Короче', btnAsk: '📨 Спросить Кирилла',
    keyboard: [
      [{ text: '💰 Прайс' }, { text: '📎 Шаблоны' }],
      [{ text: '📊 Статистика' }, { text: '📚 Что я выучил' }],
      [{ text: '❓ Пробелы' }, { text: '🌐 Language' }],
    ],
  },
  en: {
    thinking: '⏳ Still thinking about the previous question — yours is next.',
    deep: '🔎 Above is a quick draft, please do not send it yet: I am searching the club memory and documents for the full answer (usually 1–2 minutes)…',
    deepFail: '⚠️ I could not find a fuller answer: the draft above stands, please check the open point with Kirill.',
    tooShort: 'Type the question in words or forward the client message — I will answer 🤸',
    forgot: '🧹 Conversation cleared, starting fresh.',
    tplPick: '📎 Ready-made texts — tap one to get a copyable message:',
    tplCopy: '📋 Tap «Copy» above the text, then paste into WhatsApp',
    noGaps: '👍 No gaps — everything was answered from the knowledge base.',
    gapsHead: '❓ Questions where the knowledge base was not enough:',
    kbEmpty: '📚 No learned facts yet — teach me via "remember: …"',
    kbHead: '📚 What I have learned (beyond the base):',
    genErr: '⚠️ Could not generate a reply. Try again in a minute; if it repeats — tell Kirill.',
    onlyText: '🎙 I do not understand voice/files yet — send text or a chat screenshot.',
    shotErr: '⚠️ Could not read the screenshot — try again or send it as text.',
    askSent: '📨 Sent to Kirill',
    langSet: '🌐 Interface language: English',
    btnRegen: '🔄 Another version', btnShorter: '✂️ Shorter', btnAsk: '📨 Ask Kirill',
    keyboard: [
      [{ text: '💰 Prices' }, { text: '📎 Templates' }],
      [{ text: '📊 Stats' }, { text: '📚 Learned' }],
      [{ text: '❓ Gaps' }, { text: '🌐 Language' }],
    ],
  },
};
function S(chatId) { return STR[uiLang(chatId)]; }
function mainKeyboard(chatId) { return { keyboard: S(chatId).keyboard, resize_keyboard: true, is_persistent: true }; }

const BTN_ALIASES = {
  '💰 Прайс': '/prices', '📎 Шаблоны': '/templates', '📊 Статистика': '/stats',
  '📚 Что я выучил': '/kb', '❓ Пробелы': '/gaps', '🧹 Новый диалог': '/forget',
  '💰 Prices': '/prices', '📎 Templates': '/templates', '📊 Stats': '/stats',
  '📚 Learned': '/kb', '❓ Gaps': '/gaps', '🌐 Language': '/language',
};

const START_TEXTS = {
  ru:
    'Привет! Я суфлёр AcroGym 🤸\n\n' +
    '• Пришли вопрос клиента — текстом или СКРИНШОТОМ переписки WhatsApp (я его прочитаю) — ' +
    'пришлю готовый вежливый ответ (зажми → Copy → в WhatsApp).\n' +
    '• Я помню наш диалог: можно уточнять «а если детей двое?».\n' +
    '• После «———» пишу пометки лично тебе: пробелы в базе и мой совет по клиенту.\n\n' +
    'Обучение: «запомни: парковка бесплатная» → после подтверждения Кирилла запомню навсегда.\n' +
    'Внизу — кнопки: прайс, шаблоны, статистика, база, пробелы, язык.',
  en:
    "Hi! I'm the AcroGym answer assistant 🤸\n\n" +
    '• Send me a client question — as text or a WhatsApp SCREENSHOT (I can read it) — ' +
    "and I'll return a ready-to-send polite reply (long-press → Copy → WhatsApp).\n" +
    '• I remember our conversation: follow-ups like \"and for two kids?\" work.\n' +
    '• After «———» I add private notes for you: knowledge gaps and my advice on the client.\n\n' +
    'Teaching: \"remember: parking is free\" → after Kirill confirms, I keep it forever.\n' +
    'Buttons below: prices, templates, stats, learned, gaps, language.',
};

const bot = new TelegramBot(TOKEN, { polling: { interval: 1500, params: { timeout: 30 } }, request: { timeout: 60000 } }); // без таймаута long-poll виснет навсегда (см. shared/telegram.js)
const busy = new Set();
const queued = new Map();  // chatId → отложенное сообщение (пришло, пока бот думал)

// Ответ шлём ДВУМЯ сообщениями: клиентская часть (чистая, для копирования)
// с кнопками — и, отдельно, пометка для админа. Так Copy берёт только англ. текст.
async function sendAnswer(chatId, out, extraRows = []) {
  const { text: answer, lead } = takeLead(out);
  const [client, ...noteParts] = answer.split(/\n?———\n?/);
  const note = noteParts.join(' ').trim();
  const rows = [[
    { text: S(chatId).btnRegen, callback_data: 'regen' },
    { text: S(chatId).btnShorter, callback_data: 'shorter' },
  ], ...extraRows];
  await bot.sendMessage(chatId, client.trim().slice(0, 4000), {
    disable_web_page_preview: true, reply_markup: { inline_keyboard: rows } });
  if (note) {
    const head = uiLang(chatId) === 'en' ? '💬 Note for you:' : '💬 Для тебя:';
    await bot.sendMessage(chatId, (head + '\n' + note).slice(0, 4000), { disable_web_page_preview: true }).catch(() => {});
  }
  if (lead) { // клиент дал данные для записи: админ проверяет глазами и отправляет одной кнопкой
    const en = uiLang(chatId) === 'en';
    await bot.sendMessage(chatId, (en ? '📝 Booking request' : '📝 Заявка на первое занятие') + '\n\n' + card(lead), {
      reply_markup: { inline_keyboard: [[{ text: en ? '📨 Send to admins' : '📨 Передать админам', callback_data: 'lead' }]] } }).catch(() => {});
  }
}

const leadBusy = new Set();
async function onLeadButton(query) {
  const { chat, message_id: id, text } = query.message;
  const en = uiLang(chat.id) === 'en', key = chat.id + ':' + id;
  const say = (t, alert = false) => bot.answerCallbackQuery(query.id, { text: t.slice(0, 190), show_alert: alert }).catch(() => {});
  if (leadBusy.has(key)) return say(en ? 'Already sent' : 'Уже отправлено');
  leadBusy.add(key); // двойное нажатие не создаст вторую заявку
  try {
    const lead = parseCard(text);
    if (!lead) throw new Error(en ? 'no name or phone' : 'нет имени или телефона');
    await sendLead(lead, 'whatsapp');
  } catch (e) {
    leadBusy.delete(key);
    logger.error({ e: e.message }, 'заявка не ушла');
    return say((en ? '⚠️ Not sent: ' : '⚠️ Не отправилось: ') + e.message, true);
  }
  say(en ? '✅ Sent' : '✅ Отправлено');
  await bot.editMessageText(text + '\n\n' + (en ? '✅ Sent to admins' : '✅ Передано админам'), { chat_id: chat.id, message_id: id }).catch(() => {});
}

// Личка Instagram: бот отвечает сам, сюда приходит копия (владелец 27.12). Без токена выключено.
// Расписание изменилось — бот уже отвечает по-новому, владельцу короткое сообщение (27.12)
watchChanges((added, removed) => {
  const kb = fs.readFileSync(KB_PATH, 'utf8');
  const fresh = [...new Set(added.map((g) => g.split(' · ')[2]).filter((c) => c && !kb.includes(c)))];
  const list = (head, x) => (x.length ? `\n\n${head}\n` + x.slice(0, 20).map((g) => '• ' + g).join('\n') + (x.length > 20 ? `\n… ещё ${x.length - 20}` : '') : '');
  bot.sendMessage(OWNER_ID, '🔄 Расписание изменилось, бот уже отвечает по-новому.' + list('➕ Появились:', added) + list('➖ Убраны:', removed)
    + (fresh.length ? `\n\n👤 Новый тренер: ${fresh.join(', ')}. Напишите мне одним сообщением «Запомни: …», мужчина это или женщина и какой опыт, иначе клиентам отвечу «уточню».` : ''))
    .catch((e) => logger.warn({ e: e.message }, 'не отправил изменения расписания'));
});
refreshLoad();
setInterval(refreshLoad, 30 * 60e3);

const instagram = require('./instagram').start({
  bot, answer: engineAnswer, deepAnswer, looksLikeGap, safeToSend, uiLang, logQA, logger, recipients: ALLOWED,
  generate: generateText, tellAdmins: t => require('../../shared/telegram').sendToAdmin(t, { disable_web_page_preview: true }) });

// Последний вопрос берём из ПОСТОЯННОЙ истории — переживает рестарты.
function lastQuestion(chatId) {
  const stored = history._lastQ && history._lastQ[String(chatId)];
  if (stored) return stored;
  const h = history[String(chatId)] || [];
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].role === 'user' && !h[i].text.startsWith('[скриншот')) return h[i].text;
  }
  return null;
}

// Есть сомнение: быстрый черновик сразу, полный ответ следом (владелец 27.12: «умные, но быстро»).
async function goDeeper(chatId, draft, question, hist) {
  const ask = [[{ text: S(chatId).btnAsk, callback_data: 'ask_owner' }]];
  await sendAnswer(chatId, draft, ask);
  await bot.sendMessage(chatId, S(chatId).deep).catch(() => {});
  await bot.sendChatAction(chatId, 'typing').catch(() => {});
  let full;
  try { full = await deepAnswer(question, hist, uiLang(chatId)); }
  catch (e) {
    logger.warn({ e: e.message }, 'deep answer failed — остаётся черновик');
    await bot.sendMessage(chatId, S(chatId).deepFail).catch(() => {});
    return draft;
  }
  await sendAnswer(chatId, takeLead(draft).lead ? takeLead(full).text : full, looksLikeGap(full) ? ask : []); // заявка уже показана с черновиком
  return full;
}

// Скриншот переписки WhatsApp → вижн: бот читает картинку и отвечает клиенту.
async function handleScreenshot(msg) {
  const chatId = msg.chat.id;
  if (busy.has(chatId)) {
    return void bot.sendMessage(chatId, '⏳ Секунду, ещё думаю над прошлым вопросом…').catch(() => {});
  }
  busy.add(chatId);
  try {
    await bot.sendChatAction(chatId, 'typing').catch(() => {});
    const photo = msg.photo[msg.photo.length - 1]; // максимальное разрешение
    const filePath = await bot.downloadFile(photo.file_id, require('os').tmpdir());
    const data = fs.readFileSync(filePath).toString('base64');
    try { fs.unlinkSync(filePath); } catch (_) {}
    const caption = (msg.caption || '').trim();
    const q = (caption ? caption + '\n\n' : '') +
      'Attached is a SCREENSHOT of a WhatsApp conversation with a client. Read it ' +
      'carefully, find the client\'s latest unanswered question(s), and produce the reply.';
    const hist = history[String(chatId)] || [];
    let answer = await engineAnswer(q, hist, [{ media_type: 'image/jpeg', data }], uiLang(chatId));
    if (looksLikeGap(answer)) { // глубокий режим и для скриншотов: картинку уже прочитал первый проход — даём его черновик
      const dq = (caption ? caption + '\n\n' : '') + 'A client wrote in WhatsApp (screenshot). The first draft reply, written after reading the screenshot, was:\n"""\n' +
        answer + '\n"""\nResearch the open points and write the full reply to the client.';
      answer = await goDeeper(chatId, answer, dq, hist);
    } else await sendAnswer(chatId, answer);
    pushHistory(chatId, 'user', '[скриншот переписки]' + (caption ? ' ' + caption : ''));
    pushHistory(chatId, 'assistant', answer);
    logQA(chatId, '[screenshot] ' + caption, answer, looksLikeGap(answer));
    writeHeartbeat('answer-bot', 'screenshot answered');
    logger.info({ chatId }, 'Ответ по скриншоту отправлен');
  } finally {
    busy.delete(chatId);
  }
}

bot.on('message', async (msg) => {
  const chatId = msg.chat && msg.chat.id;
  let text = (msg.text || '').trim();
  if (!chatId) return;
  logger.info({ chatId, from: msg.from && msg.from.username, name: msg.from && msg.from.first_name, len: text.length, hasPhoto: !!msg.photo }, 'incoming');
  if (BTN_ALIASES[text]) text = BTN_ALIASES[text];
  if (!text) {
    if (ALLOWED.includes(chatId) && msg.photo && msg.photo.length) {
      return void handleScreenshot(msg).catch(err => {
        logger.error({ err }, 'screenshot flow failed');
        bot.sendMessage(chatId, S(chatId).shotErr).catch(() => {});
      });
    }
    if (ALLOWED.includes(chatId) && (msg.voice || msg.document || msg.video)) {
      bot.sendMessage(chatId, S(chatId).onlyText).catch(() => {});
    }
    return;
  }

  if (!ALLOWED.includes(chatId)) {
    logger.warn({ chatId, from: msg.from && msg.from.username }, 'ОТКАЗ: чат не в whitelist');
    await bot.sendMessage(chatId, 'Sorry, this is a private assistant bot for the AcroGym team.').catch(() => {});
    return;
  }
  if (await instagram.onReply(msg)) return;

  // ── Команды ──
  if (text === '/start' || text === '/help') return void bot.sendMessage(chatId, START_TEXTS[uiLang(chatId)], { reply_markup: mainKeyboard(chatId) }).catch(() => {});
  if (text === '/language') {
    return void bot.sendMessage(chatId, '🌐 Выбери язык / Choose language:', { reply_markup: { inline_keyboard: [[
      { text: '🇷🇺 Русский', callback_data: 'lang:ru' },
      { text: '🇬🇧 English', callback_data: 'lang:en' },
    ]] } }).catch(() => {});
  }
  if (text === '/forget') {
    delete history[String(chatId)]; saveHistorySoon();
    return void bot.sendMessage(chatId, S(chatId).forgot, { reply_markup: mainKeyboard(chatId) }).catch(() => {});
  }
  if (text === '/prices') {
    // Красивый клиентский прайс из шаблонов; цифры сверяются с базой регрессией.
    return void bot.sendMessage(chatId, TEMPLATES.prices.text, { reply_markup: mainKeyboard(chatId) }).catch(() => {});
  }
  if (text === '/templates') {
    const kb = Object.entries(TEMPLATES).map(([key, t]) => [{ text: t.label[uiLang(chatId)] || t.label.en, callback_data: 'tpl:' + key }]);
    return void bot.sendMessage(chatId, S(chatId).tplPick, { reply_markup: { inline_keyboard: kb } }).catch(() => {});
  }
  if (text === '/stats') {
    let lines = [];
    try { lines = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch (_) {}
    const week = lines.filter(x => Date.now() - new Date(x.ts).getTime() < 7 * 864e5);
    const gaps = week.filter(x => x.gap).length;
    const out = `📊 За 7 дней: вопросов ${week.length}, из них без ответа в базе — ${gaps}.\nВсего за всё время: ${lines.length}.` +
      (gaps ? '\n\nПосмотреть пробелы: /gaps' : '');
    return void bot.sendMessage(chatId, out).catch(() => {});
  }
  if (text === '/kb') {
    const kb = fs.readFileSync(KB_PATH, 'utf8');
    const m = kb.match(/## Learned facts[\s\S]*$/);
    const out = m && m[0].split('\n').slice(1).join('\n').trim()
      ? S(chatId).kbHead + '\n' + m[0].split('\n').slice(1).join('\n').trim()
      : S(chatId).kbEmpty;
    return void bot.sendMessage(chatId, out.slice(0, 4000)).catch(() => {});
  }
  if (text === '/gaps') {
    const gaps = readGaps();
    const out = gaps.length
      ? S(chatId).gapsHead + '\n\n' + gaps.map((g, i) => `${i + 1}. ${g.q}`).join('\n')
      : S(chatId).noGaps;
    return void bot.sendMessage(chatId, out.slice(0, 4000)).catch(() => {});
  }

  // ── Обучение: «запомни: …» / /learn … ──
  const learnMatch = text.match(/^(?:\/learn|запомни|remember)[:\s]+([\s\S]+)/i);
  if (learnMatch) {
    try {
      await bot.sendChatAction(chatId, 'typing').catch(() => {});
      const fact = (await generateText(buildFactPrompt(learnMatch[1]))).trim();
      const preview = await bot.sendMessage(chatId,
        `📚 Добавить в базу знаний?\n\n${fact}\n\n(подтвердить может Кирилл)`,
        { reply_markup: { inline_keyboard: [[
          { text: '✅ Добавить', callback_data: 'kb_add' },
          { text: '❌ Отмена', callback_data: 'kb_cancel' },
        ]] } });
      pendingFacts.set(preview.message_id, { fact, proposedBy: chatId });
      if (pendingFacts.size > 20) pendingFacts.delete(pendingFacts.keys().next().value);
    } catch (err) {
      logger.error({ err }, 'learn flow failed');
      await bot.sendMessage(chatId, '⚠️ Не получилось оформить факт, попробуй ещё раз.').catch(() => {});
    }
    return;
  }

  // ── Обычный вопрос → ответ ──
  if (text.replace(/[\s\p{Emoji}]/gu, '').length < 3) {
    return void bot.sendMessage(chatId, S(chatId).tooShort).catch(() => {});
  }
  if (busy.has(chatId)) {
    queued.set(chatId, text); // ответим сразу после текущего
    await bot.sendMessage(chatId, S(chatId).thinking).catch(() => {});
    return;
  }
  await answerText(chatId, text);
});

async function answerText(chatId, text) {
  busy.add(chatId);
  try {
    await bot.sendChatAction(chatId, 'typing').catch(() => {});
    const hist = history[String(chatId)] || [];
    let answer = await engineAnswer(text, hist, null, uiLang(chatId));
    if (looksLikeGap(answer)) answer = await goDeeper(chatId, answer, text, hist); // нестандартный вопрос (владелец 05.10)
    else await sendAnswer(chatId, answer);
    pushHistory(chatId, 'user', text);
    pushHistory(chatId, 'assistant', answer);
    logQA(chatId, text, answer, looksLikeGap(answer));
    writeHeartbeat('answer-bot', 'answered ok');
    logger.info({ chatId, q: text.slice(0, 80) }, 'Ответ отправлен');
  } catch (err) {
    logger.error({ err, chatId }, 'Ошибка генерации ответа');
    await bot.sendMessage(chatId,
      S(chatId).genErr).catch(() => {});
  } finally {
    busy.delete(chatId);
    const next = queued.get(chatId);
    if (next) { queued.delete(chatId); answerText(chatId, next).catch(() => {}); }
  }
}

// ── Подтверждение фактов (гейт: только Кирилл) ──
bot.on('callback_query', async (query) => {
  const data = query.data || '';
  const msg = query.message;
  if (data.startsWith('ig:')) {
    if (!msg || !ALLOWED.includes(msg.chat.id)) return void bot.answerCallbackQuery(query.id).catch(() => {});
    return void instagram.onButton(query);
  }
  if (data === 'lead') {
    if (!msg || !ALLOWED.includes(msg.chat.id)) return void bot.answerCallbackQuery(query.id).catch(() => {});
    return void onLeadButton(query);
  }
  if (data.startsWith('lang:')) {
    const chatId = msg && msg.chat && msg.chat.id;
    if (!chatId || !ALLOWED.includes(chatId)) return void bot.answerCallbackQuery(query.id).catch(() => {});
    setPreferredLanguage(chatId, data.slice(5));
    bot.answerCallbackQuery(query.id).catch(() => {});
    return void bot.sendMessage(chatId, S(chatId).langSet, { reply_markup: mainKeyboard(chatId) }).catch(() => {});
  }
  if (data === 'ask_owner') {
    const chatId = msg && msg.chat && msg.chat.id;
    if (!chatId || !ALLOWED.includes(chatId)) return void bot.answerCallbackQuery(query.id).catch(() => {});
    const q = lastQuestion(chatId) || '(вопрос не сохранился)';
    bot.sendMessage(OWNER_ID, `📨 Вопрос от Кристины/админа, на который у меня нет ответа в базе:\n\n«${q}»\n\nОтветь мне «запомни: …» — и я закрою этот пробел навсегда.`).catch(() => {});
    return void bot.answerCallbackQuery(query.id, { text: S(chatId).askSent }).catch(() => {});
  }
  if (data === 'regen' || data === 'shorter') {
    const chatId = msg && msg.chat && msg.chat.id;
    if (!chatId || !ALLOWED.includes(chatId)) return void bot.answerCallbackQuery(query.id).catch(() => {});
    const q = lastQuestion(chatId);
    if (!q || busy.has(chatId)) return void bot.answerCallbackQuery(query.id, { text: q ? '⏳ Уже думаю…' : (uiLang(chatId) === 'en' ? 'Question not found — ask again' : 'Вопрос не найден — задай заново') }).catch(() => {});
    busy.add(chatId);
    bot.answerCallbackQuery(query.id, { text: data === 'regen' ? '🔄 Пишу другой вариант…' : '✂️ Сокращаю…' }).catch(() => {});
    (async () => {
      try {
        await bot.sendChatAction(chatId, 'typing').catch(() => {});
        const hist = history[String(chatId)] || [];
        const prevA = (history._lastA || {})[String(chatId)] || '';
        // Кнопки ПЕРЕДЕЛЫВАЮТ последний ответ, а не отвечают заново: без
        // этого при потере контекста выходил бред («Yes, price per child»).
        const base = prevA
          ? `\n\nThe reply that was already sent to the client:\n"""\n${prevA}\n"""\n`
          : '';
        const extra = data === 'regen'
          ? base + '\n(Kristina asks for an ALTERNATIVE version of the reply above. Rephrase it with different wording and structure, but keep the SAME facts, prices and ALL core recommendations — more classes per week for results, a steady monthly plan. No new angles, offers, facts or topics. This is a rewrite, not a rethink.)'
          : base + '\n(Kristina asks for a SHORTER version of the reply above. HARD LIMIT: 6 short lines max, under 60 words. Keep: the direct answer, the most relevant price line, ONE sentence with the core recommendation (2×/week for faster progress, same price per class), one short closing question. Cut everything else. Do NOT re-answer the question from scratch — condense the reply above.)';
        const answer = (await generateText(buildAnswerPrompt(q + extra, hist, uiLang(chatId))) || '').trim();
        if (answer) {
          await sendAnswer(chatId, answer);
          pushHistory(chatId, 'assistant', answer);
        }
      } catch (err) { logger.error({ err }, 'regen/shorter failed'); }
      finally { busy.delete(chatId); }
    })();
    return;
  }
  if (data.startsWith('tpl:')) {
    const t = TEMPLATES[data.slice(4)];
    // Блок кода: в Telegram у него кнопка «Copy» — текст для WhatsApp копируется одним нажатием.
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (t && msg) await bot.sendMessage(msg.chat.id, '<pre><code class="language-WhatsApp">' + esc(t.text) + '</code></pre>', { parse_mode: 'HTML', disable_web_page_preview: true }).catch(() => {});
    return void bot.answerCallbackQuery(query.id, { text: msg ? S(msg.chat.id).tplCopy : '📋' }).catch(() => {});
  }
  if (!msg || !pendingFacts.has(msg.message_id)) {
    return void bot.answerCallbackQuery(query.id).catch(() => {});
  }
  const { fact } = pendingFacts.get(msg.message_id);
  if (data === 'kb_add') {
    if (query.from.id !== OWNER_ID) {
      return void bot.answerCallbackQuery(query.id, { text: '⛔ Подтвердить может только Кирилл', show_alert: true }).catch(() => {});
    }
    try {
      appendFact(fact);
      pendingFacts.delete(msg.message_id);
      await bot.editMessageText(`✅ Добавлено в базу знаний:\n\n${fact}`, { chat_id: msg.chat.id, message_id: msg.message_id });
      await bot.answerCallbackQuery(query.id, { text: '📚 Запомнил навсегда' }).catch(() => {});
      logger.info({ fact: fact.slice(0, 100) }, 'KB fact approved');
    } catch (err) {
      logger.error({ err }, 'appendFact failed');
      await bot.answerCallbackQuery(query.id, { text: '⚠️ Ошибка записи' }).catch(() => {});
    }
  } else if (data === 'kb_cancel') {
    pendingFacts.delete(msg.message_id);
    await bot.editMessageText('❌ Отменено, в базу не добавлял.', { chat_id: msg.chat.id, message_id: msg.message_id }).catch(() => {});
    await bot.answerCallbackQuery(query.id).catch(() => {});
  }
});

bot.on('polling_error', (err) => logger.warn({ err: err.message }, 'polling_error'));
process.on('uncaughtException', (err) => logger.fatal({ err }, 'Uncaught exception'));
process.on('unhandledRejection', (err) => logger.error({ err }, 'Unhandled rejection'));

// Понедельник 09:00 — дайджест пробелов владельцу (если накопились).
cron.schedule('0 9 * * 1', () => {
  const gaps = readGaps(20);
  if (!gaps.length) return;
  const out = '📚 Answer Bot: за неделю накопились вопросы без ответа в базе.\n' +
    'Ответь на них через «запомни: …» — и бот будет закрывать их сам:\n\n' +
    gaps.map((g, i) => `${i + 1}. ${g.q}`).join('\n');
  bot.sendMessage(OWNER_ID, out.slice(0, 4000)).catch(() => {});
}, { timezone: process.env.TIMEZONE || 'Asia/Qatar' });

// Пульс сразу и каждые 5 минут: getMe (жив ли Telegram-канал) + самолечение поллинга.
// Watchdog следит за свежестью этого heartbeat и рестартует при зависании.
// Heartbeat — только после настоящего getMe: прежний «started v2» при старте без связи с Telegram давал ложное «✅ восстановлен» (18.11).
async function pulse() {
  try {
    if (!bot.isPolling()) {
      logger.warn('polling мёртв — перезапускаю');
      await bot.startPolling().catch(() => {});
    }
    await bot.getMe();
    writeHeartbeat('answer-bot', 'getMe ok');
  } catch (e) {
    logger.warn({ e: e.message }, 'пульс не прошёл — heartbeat не обновляю');
  }
}
pulse();
setInterval(pulse, 5 * 60 * 1000);
logger.info({ allowed: ALLOWED, owner: OWNER_ID }, 'Answer-bot v2 running ✅ (память, обучение, советы)');
