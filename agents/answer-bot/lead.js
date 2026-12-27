'use strict';

// Запись на первое занятие (владелец 27.12): бот собирает имя, телефон и возраст, заявка уходит
// в тот же приёмник, что и форма сайта → таблица «Leads» → карточка админам (lead-helper).
// Модель кладёт данные последней строкой ответа: LEAD: {"name":…,"phone":…,"child_age":…}

const { normalizePhone } = require('../../shared/normalize');

const URL_ = process.env.SITE_LEAD_WEBHOOK_URL || 'http://127.0.0.1:5678/webhook/acrogym-lead'; // не LEAD_WEBHOOK_URL: тот для Meta
const LINE = /^[ \t`*]*LEAD:[ \t]*(.*)$/gm;

function clean(l) {
  const s = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
  const name = s(l && l.name, 120), phone = normalizePhone(s(l && l.phone, 40)) || '';
  return name && phone.length >= 8 && phone.length <= 15 ? { name, phone, child_age: s(l.child_age, 20) } : null;
}

/** Ответ модели → { text: без служебной строки, lead: проверенная заявка или null }. */
function takeLead(out) {
  let lead = null;
  const text = String(out).replace(LINE, (_, raw) => {
    try { lead = clean(JSON.parse(raw.replace(/[`*\s]+$/, ''))) || lead; } catch (_) { /* битая строка: просто не показываем */ }
    return '';
  }).trim();
  return { text, lead };
}
const withLead = (text, lead) => (lead ? `${text}\nLEAD: ${JSON.stringify(lead)}` : text);

/** Телефон клиент написал сам, а не модель придумала: последние 8 цифр есть в одном из его сообщений. */
const phoneFrom = (lead, texts) => texts.some((t) => (normalizePhone(t) || '').includes(lead.phone.slice(-8)));

async function sendLead(lead, source, fetchFn = fetch) {
  const { child_age, ...rest } = lead;
  const r = await fetchFn(URL_, { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', 'x-webhook-token': process.env.LEAD_WEBHOOK_TOKEN },
    body: JSON.stringify({ ...rest, ...(child_age ? { child_age } : {}), source }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || 'HTTP ' + r.status);
}

// Карточка заявки в чате админа: данные живут в самом сообщении, поэтому кнопка переживает рестарт.
const card = (l) => `👤 ${l.name}\n📞 ${l.phone}` + (l.child_age ? `\n🎂 ${l.child_age}` : '');
const parseCard = (t) => { const f = (e) => (String(t).match(new RegExp(`^${e} (.+)$`, 'mu')) || [])[1]; return clean({ name: f('👤'), phone: f('📞'), child_age: f('🎂') }); };

module.exports = { takeLead, withLead, phoneFrom, sendLead, card, parseCard };

if (require.main === module) (async () => {
  const assert = require('assert');
  const l = { name: 'Sara', phone: '97455512345', child_age: '6' };
  assert.deepEqual(takeLead('Hi!\n———\nnote\nLEAD: {"name":"Sara","phone":"+974 5551 2345","child_age":6}'), { text: 'Hi!\n———\nnote', lead: l });
  assert.deepEqual(takeLead('Hi\n`LEAD: {"name":"Sara","phone":"55512345","child_age":"6"}`'), { text: 'Hi', lead: l });
  assert.deepEqual(takeLead('Hi\nLEAD: {"name":"Sara","phone":""}'), { text: 'Hi', lead: null });
  assert.deepEqual(takeLead('Hi\nLEAD: oops'), { text: 'Hi', lead: null });
  assert.deepEqual(takeLead(withLead('Hi', l)), { text: 'Hi', lead: l });
  assert(phoneFrom(l, ['hello', 'Sara, ٥٥٥١ ٢٣٤٥']) && !phoneFrom(l, ['Sara 6 years', '5551']));
  assert.deepEqual(parseCard('📝 Заявка\n\n' + card(l)), l);
  let req;
  await sendLead(l, 'instagram', async (u, o) => { req = [u, JSON.parse(o.body)]; return { ok: true, json: async () => ({ ok: true }) }; });
  assert(/\/acrogym-lead$/.test(req[0])); assert.deepEqual(req[1], { ...l, source: 'instagram' });
  await assert.rejects(sendLead(l, 'x', async () => ({ ok: false, status: 400, json: async () => ({ ok: false, error: 'phone' }) })), /phone/);
  console.log('✅ lead.js: самопроверка пройдена');
})().catch((e) => { console.error('❌', e); process.exit(1); });
