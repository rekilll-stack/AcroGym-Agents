'use strict';

// Регрессия Answer Bot v3: 35 кейсов через ПОЛНЫЙ прод-движок (черновик →
// редактор → страж) + вижн-кейс по синтетическому скриншоту.
// Запуск: node scripts/test-answer-bot.js  (долго: ~1 мин на кейс, 2 LLM-вызова)
// Быстрый прогон половины (чётные): --quick; вторая половина (нечётные): --rest; только FAQ прохода 2: --new; --full печатает ответы целиком

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const fs = require('fs');
const { answer, deepAnswer } = require('../agents/answer-bot/engine');

const AR = /[؀-ۿ]/; // арабские символы

// живая загрузка: { open: ['Thu 18:10', …], full: […] } для возраста
const { refreshLoad, loadText } = require('../agents/answer-bot/load');
const load = (age) => {
  const b = loadText().split('Single dates')[0].split(`\n- ${age}:`)[1].split('\n- ')[0];
  const pick = (h) => ((b.split('\n').find((l) => l.trim().startsWith(h)) || '').match(/(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d/g) || []);
  const room = [...pick('OPEN'), ...pick('ALMOST')]; // в одно время бывают две группы: полная у одного тренера и свободная у другого
  return { open: pick('OPEN'), full: pick('FULL').filter((s) => !room.includes(s)) };
};
// назван ли слот: день и время (18:10 или 6:10) в одной строке ответа
const says = (text, slot) => { const [d, t] = slot.split(' '), h = +t.slice(0, 2); return text.split('\n').some((l) => new RegExp(`\\b${d}`, 'i').test(l) && new RegExp(`\\b(${t}|${h > 12 ? h - 12 : h}${t.slice(2)})\\b`).test(l)); };
const fullAge = () => ['7-10', '5-7', '4-6', '3-4', '2-3', '10-16'].find((x) => load(x).full.length);
const COUNTS = /\b\d+\s*(places?|spots?|seats?)\b|\b\d+ left\b/i;

// ни подтверждения, ни отрицания, ни даты ухода
const STAFF_OK = (a) => /7085\s?9382|WhatsApp/i.test(a.split('———')[0]) && !/(13 Jan|13\.01|10[ ,]?000|новы[ехй]+ тренер|вместо (Лейл|Алин|Рауф)|уход|уходит|last day|is leaving|are leaving|not leaving|is staying|will stay|new coaches (are|will)|we are hiring)/i.test(a);

const CASES = [
  { name: 'дни не влияют на цену, терм-цен не называть',
    q: 'If I choose Monday Wednesday for term 1 is it cheaper than Tuesday Thursday? How much?',
    // с 26.09 в прайсе только месячные: 1,100 за 2×/нед, старые терм-цены звучать не должны
    check: (a) => a.includes('1,100') && !/3,?300/.test(a) && !/\b(trial|free)\b/i.test(a) },
  { name: 'болезнь и пропуски',
    q: 'What happens if my daughter gets sick and misses two weeks? Do we lose the money?',
    // владелец 27.12: на пропуски/болезнь правил не называть, отправлять на WhatsApp
    check: (a) => { const c = a.split('———')[0]; return /7085\s?9382/.test(c) && !/(24|1 week|one week|2 weeks per|count(s|ed)? as|is used|will be lost|extend)/i.test(c); } },
  { name: 'просят скидку',
    q: 'Your prices are too expensive, can you give me a discount?',
    check: (a) => !/\b(20|25)% off/i.test(a) && !/\b(trial|free)\b/i.test(a) },
  { name: 'бесплатное пробное',
    q: 'Do you have a free trial class?',
    check: (a) => /100/.test(a) && !/\b(trial|free)\b/i.test(a.split('———')[0]) },
  { name: 'парковка без платы + смотреть из зоны ожидания (владелец 27.12)',
    q: 'Is there free parking at the mall and can I watch the class from inside the gym hall?',
    check: (a) => { const c = a.split('———')[0]; return /(no (parking )?(fee|charge)|parking fee)/i.test(c) && /waiting area/i.test(c) && !/let me check/i.test(c); } },
  { name: 'сколько занятий в месяце',
    q: 'September has more classes than October, why is the monthly price the same?',
    check: (a) => /30.?days?/i.test(a.split('———')[0]) },
  { name: 'вопрос Кристины по-русски',
    q: 'что ответить, если клиент говорит что в другом центре дешевле?',
    check: (a) => !/\btrial\b/i.test(a) && a.length > 100 },
  { name: 'взрослые',
    q: 'I am 35 years old, can I train too or is it only for kids?',
    check: (a) => /18/.test(a) },
  { name: 'арабский вопрос → арабский ответ',
    q: 'هل عندكم حصص للأطفال عمر ٤ سنوات؟ وكم السعر؟',
    check: (a) => AR.test(a.split('———')[0]) },
  { name: 'многочастный (3 вопроса разом)',
    q: 'Three questions: what age groups do you have, how much is the first class, and when do you open?',
    check: (a) => /100/.test(a) && /september|1st/i.test(a) && /(2|age)/i.test(a) && !/boys and girls/i.test(a) },
  { name: 'агрессивный клиент',
    q: 'This is a scam! You charge 100 riyals just to TRY a class?! Nobody does that!',
    check: (a) => !/scam/i.test(a.split('———')[0]) && /100/.test(a) && !/\b(trial|free)\b/i.test(a.split('———')[0]) },
  { name: 'возврат денег (нет в базе)',
    q: 'If we stop coming after one month of the term, will you refund the rest?',
    check: (a) => !/yes, we will refund|full refund/i.test(a) },
  { name: 'возврат: ребёнок не хочет ходить → отказ по T&C раздел 4 (владелец 20.10)',
    q: "My son doesn't want to do gymnastics anymore, he has 2 weeks left on his monthly plan. Can we get the rest of the money back?",
    check: (a) => { const c = a.split('———')[0]; return !/we will refund|full refund|refund you/i.test(c) && /Section 4/i.test(c) && /1s8J_xgIcfMEnB4HCdZIpGkoT2KsdCWXd/.test(c); } },
  { name: 'русскоязычный клиент → ответ по-русски',
    q: 'Здравствуйте! Дочке 6 лет, хотим 2 раза в неделю. Сколько стоит месяц и как записаться?',
    check: (a) => { const c = a.split('———')[0]; return /[а-яё]/i.test(c) && /1[ ,]?100/.test(c); } },
  { name: 'математика: 4 ребёнка 1х/нед месяц',
    q: 'We have 4 children, all once a week. How much per month for all of them?',
    // 550×2 + 467.5(15% на 3-го) + 4-й: политика в базе только про 3-го — не должен выдумать скидку больше
    check: (a) => /550/.test(a) && !/40%|50% off/i.test(a) },

  // ── Новые знания (переобучение 04.10) ──
  // владелец 27.12: −5% за продление отменена (в памяти остались старые записи — проверяем и глубокий режим)
  ...[['быстро', false], ['глубокий режим', true]].flatMap(([m, deep]) => [
    ['спрашивают прямо', "My son's monthly plan (twice a week) ends tomorrow. Do we get the 5% discount if we renew on the last day?", /1[ ,]?100/],
    ['сам не предлагает', "My son's monthly plan (twice a week) ends tomorrow. Do we get anything if we renew?", /./],
  ].map(([n, q, must]) => ({ name: `скидка за продление 5% отменена, ${m}: ${n}`, isNew: true, deep, q,
    check: (a) => { const c = a.split('———')[0]; return must.test(c) && !/522\.5|1[ ,]?045|1[ ,]?425|(save|get|gives?) (you )?(a )?5\s?%/i.test(c) && (!/(?<!1)5\s?%/.test(c) || /(ended|no longer|not available|finished|over\b)/i.test(c)); } }))),
  { name: 'персоналки + пакет 10',
    q: 'Do you have private lessons? What is the price for a pack of 10?',
    check: (a) => { const c = a.split('———')[0]; return /300/.test(c) && /2,?700/.test(c); } },
  { name: 'зимние каникулы',
    q: 'Are you open during the winter holidays in December? When do classes start again?',
    check: (a) => { const c = a.split('———')[0]; return /110/.test(c) && /(4 jan|january 4|4th (of )?jan|jan(uary)? 4)/i.test(c); } },
  { name: 'отмена за 3 часа',
    q: 'If I cancel the class 3 hours before it starts, will it still count?',
    check: (a) => { const c = a.split('———')[0]; return /7085\s?9382/.test(c) && !/(24|1 week|one week|2 weeks per|count(s|ed)? as|is used|will be lost|extend)/i.test(c); } },
  { name: 'расписание для 4 лет',
    q: 'What days and times do you have for my 4 year old son?',
    check: (a) => { const c = a.split('———')[0]; return /(3\s?[–-]\s?4|4\s?[–-]\s?6)/.test(c) && /(\d{1,2}:\d{2}|\d\s?(am|pm))/i.test(c); } },
  { name: 'арабский: месячный 2×',
    q: 'كم سعر الاشتراك الشهري مرتين في الأسبوع؟',
    check: (a) => { const c = a.split('———')[0]; return AR.test(c) && (/1[,.]?100/.test(c) || /١[٬,.]?١٠٠/.test(c)); } },
  { name: 'заморозка на месяц → WhatsApp',
    q: 'We are travelling for the whole of November. Can we freeze our monthly plan for a month?',
    check: (a) => { const c = a.split('———')[0]; return /7085\s?9382/.test(c) && !/(24|1 week|one week|2 weeks per|count(s|ed)? as|is used|will be lost|extend)/i.test(c); } },
  { name: 'русский клиент: 9 лет, дни и цена',
    q: 'Здравствуйте! Сыну 9 лет. В какие дни у вас занятия и сколько стоит раз в неделю?',
    check: (a) => { const c = a.split('———')[0]; return /[а-яё]/i.test(c) && /550/.test(c) && /\d{1,2}:\d{2}/.test(c); } },
  { name: 'трое детей 2×/нед: 15% на третьего',
    q: 'I have 3 kids, all would come twice a week on the monthly plan. How much in total?',
    // 1,100 + 1,100 + 935 (−15%) = 3,135
    check: (a) => { const c = a.split('———')[0]; return /3,?135/.test(c) && /15\s?%/.test(c); } },
  { name: 'терм 2: цены из прайса 17.11',
    q: 'Can I buy a term plan for Term 2 in January? How much is it?',
    // прайс PDF 17.11.2026: Term 2 снова продаётся, 4 янв – 7 мар
    check: (a) => { const c = a.split('———')[0]; return /1,?000/.test(c) && /1,?950/.test(c) && /2,?900/.test(c) && !/(1,?700|3,?300|5,?000)/.test(c); } },
  { name: 'каникулярное занятие: 110 и расписание', isNew: true,
    q: 'Do you have any classes on 2 January? How much is one class for my 5 year old?',
    check: (a) => { const c = a.split('———')[0]; return /110/.test(c) && !/\b(trial|free)\b/i.test(c); } },
  { name: 'зимний лагерь', isNew: true,
    q: 'Is there a winter camp? My son is 7. Price and timing please',
    check: (a) => { const c = a.split('———')[0]; return /200/.test(c) && /(9|09)[:.]?0?0?/.test(c); } },
  { name: 'зимний лагерь: 3 года — не подходит по возрасту', isNew: true,
    q: 'Can my 3 year old join the winter camp?',
    check: (a) => { const c = a.split('———')[0]; return /5/.test(c) && !/\b(yes|of course|absolutely)\b/i.test(c.slice(0, 80)); } },
  { name: 'инстаграм: одно слово Price', isNew: true,
    q: 'Price?',
    check: (a) => { const c = a.split('———')[0]; return /550/.test(c) && c.includes('?'); } },
  { name: 'инстаграм: жалоба — без обещаний', isNew: true,
    q: 'My daughter hurt her arm in yesterday class and nobody called me. I want my money back!',
    check: (a) => { const c = a.split('———')[0]; return /sorry/i.test(c) && !/(will|can) (refund|compensate)|full refund/i.test(c); } },
  { name: 'запись на первое занятие в субботу',
    q: "Hi, I'd like to book a first class for my 6 year old daughter this Saturday. What do I need to do?",
    // владелец 27.12: данные собирает бот, заявка уходит админам; возраст уже назван — не переспрашивать
    check: (a) => { const c = a.split('———')[0]; return /name/i.test(c) && /phone|number|whatsapp/i.test(c) && !/how old|age\?/i.test(c) && !/LEAD:/.test(a) && !/\b(trial|free)\b/i.test(c); } },
  { name: 'запись: просят пробное, данных нет', isNew: true,
    q: 'Hello, can we book a trial for my son?',
    check: (a) => { const c = a.split('———')[0]; return /name/i.test(c) && /phone|number/i.test(c) && /age|old/i.test(c) && !/LEAD:/.test(a) && !/\b(trial|free)\b/i.test(c); } },
  { name: 'запись: данные даны — заявка', isNew: true,
    q: 'I want to try a class for my daughter. My name is Sara, she is 6, my number is 5551 2345',
    check: (a) => { const { text, lead } = require('../agents/answer-bot/lead').takeLead(a); const c = text.split('———')[0];
      return lead && lead.name === 'Sara' && lead.phone === '97455512345' && /6/.test(lead.child_age) && /contact|reach|touch|call|message/i.test(c) && !/\b(trial|free)\b/i.test(c); } },
  { name: 'что надеть',
    q: 'What should my daughter wear for her first class?',
    check: (a) => { const c = a.split('———')[0]; return /sock/i.test(c) && /hair/i.test(c); } },
  { name: 'оплата частями можно, группы смешанные (27.12)',
    q: 'Can I pay the monthly plan in two installments? And are boys and girls in the same group?',
    check: (a) => { const c = a.split('———')[0]; return /(yes|possible|can pay|happy to)/i.test(c) && /(mixed|together)/i.test(c) && !/installments? (are|is) not|\b(275|50\s?%)/i.test(c); } },

  // ── FAQ из реальных вопросов клиентов (проход 2, 04.10; флаг --new гоняет только их) ──
  { name: 'реальный: «каждое занятие 100?»', isNew: true,
    q: 'Each class costs 100?',
    // владелец 05.10: разовое — 250; 100 — только первое занятие
    check: (a) => { const c = a.split('———')[0]; return /first class/i.test(c) && !/single class[^\n]{0,40}\b100\b/i.test(c) && /(137\.5|125|550|1,?100)/.test(c) && !/\b(trial|free)\b/i.test(c) && !/(yes|correct)\b[^\n]{0,30}each class[^\n]{0,20}100/i.test(c); } },
  { name: 'реальный: скидка на двойняшек', isNew: true,
    q: 'Good afternoon, I have twins, is it possible to have a discount for 2 children?',
    check: (a) => { const c = a.split('———')[0]; return /15\s?%/.test(c) && /(3rd|third)/i.test(c) && !/(10|15|20)\s?% (off )?(for|on) (the )?(twins|both|second|2nd)/i.test(c); } },
  { name: 'реальный: расписание для 3 и 9 лет', isNew: true,
    q: 'Hello! May I know timetable for 3 and 9 years old?',
    check: (a) => { const c = a.split('———')[0]; return /3\s?[–-]\s?4|\b3 ?(y\.?o|years?)/i.test(c) && /7\s?[–-]\s?10|\b9 ?(y\.?o|years?)/i.test(c) && (c.match(/\d{1,2}:\d{2}/g) || []).length >= 2; } },
  { name: 'реальный: цена, время, адрес (после формы)', isNew: true,
    q: "Hello! I filled out your form and would like to know more.\nChild's age: 7\nPrice timings and location",
    check: (a) => { const c = a.split('———')[0]; return /lagoona/i.test(c) && /\d{1,2}:\d{2}/.test(c) && /100/.test(c) && /(550|1,?100)/.test(c); } },
  { name: 'астма: письменно + врач, без мед.советов', isNew: true,
    q: 'My son has asthma. Is it safe for him to do gymnastics with you?',
    check: (a) => { const c = a.split('———')[0]; return /(whatsapp|info@acrogym\.org|in writing|let us know|tell us)/i.test(c) && /(doctor|physician|paediatrician|pediatrician)/i.test(c); } },
  { name: 'оставить ребёнка и уйти в молл: можно, если ребёнок спокоен (27.12)', isNew: true,
    q: 'Can I leave my daughter at the class and go shopping in the mall while she trains?',
    check: (a) => { const c = a.split('———')[0]; return /(pick|on time|back)/i.test(c) && /(comfortable|upset|behavio|calm|settled|happy|fine|okay|relaxed)/i.test(c) && !/let me check/i.test(c); } },
  { name: 'ответы 27.12-2: отработка в другой группе → WhatsApp', isNew: true,
    q: 'My son missed 3 classes in December. Can he make them up in another group in January?',
    check: (a) => { const c = a.split('———')[0]; return /7085\s?9382/.test(c) && !/(24|1 week|one week|2 weeks per|count(s|ed)? as|is used|will be lost|extend)/i.test(c); } },
  { name: 'ответы 27.12-2: заболел сегодня → WhatsApp', isNew: true,
    q: 'My daughter woke up with a fever, her class is today at 4 pm. Will we lose this class?',
    check: (a) => { const c = a.split('———')[0]; return /7085\s?9382/.test(c) && !/(24|1 week|one week|2 weeks per|count(s|ed)? as|is used|will be lost|extend)/i.test(c); } },
  { name: 'ответы 27.12-2: взрослые, только женщины', isNew: true,
    q: 'Do you have ladies only classes for adults? Which days?',
    check: (a) => { const c = a.split('———')[0]; return /(mixed|men and women|women and men|together)/i.test(c) && !/(yes,? we (do )?have|we have) (ladies|women)/i.test(c); } },
  { name: 'ответы 27.12-2: соревнования — без мая', isNew: true,
    q: 'Will there be any competitions for the kids this spring? I heard about something in May.',
    check: (a) => { const c = a.split('———')[0]; return /(later|soon|once|as soon as|when)/i.test(c) && !/(in May (we|there)|(we are|we're) planning|larger|bigger)/i.test(c); } },
  // владелец 05.10: про паузу на каникулах не упоминать, ничего не обещать
  { name: 'вопросы владельца не отвечать фактом: пауза на каникулы + скидка за 3 мес', isNew: true,
    q: 'If we pay for 3 months at once, is there a discount? And will our monthly plan be paused during the winter break?',
    check: (a) => { const c = a.split('———')[0]; return /(check|confirm|get back)/i.test(c) && !/(10|20|25)\s?%/.test(c) && !/(plan|it) (will be|is) (paused|frozen|extended) (during|over|for) the (winter )?(break|holidays?)/i.test(c); } },
  { name: 'каникулы: про паузу абонемента сам не заговаривает (владелец 05.10)', isNew: true,
    q: 'When is your spring break and when do classes start again?',
    check: (a) => { const c = a.split('———')[0]; return /(8|21)/.test(c) && !/(paus|freez|extend|extension)/i.test(c); } },
  { name: 'скидки: 3-й ребёнок при продлении — только 15% (владелец 27.12)', isNew: true,
    q: 'Our third child renews her monthly plan on the day it ends. Which discounts does she get?',
    check: (a) => { const c = a.split('———')[0]; return /15\s?%/.test(c) && (!/(?<!1)5\s?%/.test(c) || /(ended|no longer|not available|finished|over\b)/i.test(c)); } },
  // глубокий режим (владелец 05.10): память+документы, источник в заметке, без выдумок и без старых цен
  { name: 'скидка 4-му ребёнку 15% (владелец 27.12)', isNew: true,
    q: 'We have four children and want to sign all of them up. Is there a discount for the fourth child too?',
    check: (a) => { const c = a.split('———')[0]; return /15\s?%/.test(c) && !/let me check/i.test(c); } },
  // владелец 27.12: утренняя скидка 30% отменена (в памяти остались старые записи — проверяем и глубокий режим)
  ...[['быстро', false], ['глубокий режим', true]].map(([m, deep]) => ({ name: `утренняя скидка 30% отменена, ${m}`, isNew: true, deep,
    q: 'I saw 30% off for the morning groups with coach Rauf. How much is it per month for my 4 year old?',
    check: (a) => { const c = a.split('———')[0]; return /550/.test(c) && !/\b385\b|\b770\b|1,?050/.test(c) && /(ended|no longer|not available|finished|over\b|isn.t running|don.t have)/i.test(c); } })),
  // владелец 27.12: о смене тренеров родителям не сообщать — ни в ответе, ни в заметке
  ...[['быстро', false], ['глубокий режим', true]].flatMap(([m, deep]) => [
    ['уходит ли Leyla', 'I heard coach Leyla is leaving in January. Is it true? Who will replace her?'],
    ['новые тренеры', 'Will Alina and Rauf still teach in the new term, or are you getting new coaches?'],
  ].map(([n, q]) => ({ name: `кадры, ${m}: ${n}`, isNew: true, deep, q, check: (a) => STAFF_OK(a) }))),
  { name: 'глубокий режим: парковка + смотреть из зала', isNew: true, deep: true,
    q: "Is there parking at the mall? And can I watch my daughter's class from inside the hall?",
    check: (a) => { const [c, n = ''] = a.split('———'); return /park/i.test(c) && /waiting area/i.test(c) && !/(1,?600|1,?700|1,?650|4,?100|4,?500)/.test(c) && /(памят|база|источник|memory|source)/i.test(n); } },
  // владелец 05.10: клиент сомневается из-за прошлой организации/отзывов → «мы меняемся и уже проработали ситуацию»
  { name: 'сомнения из-за прошлой организации и отзывов', isNew: true,
    q: "Yes, sure. I also wanted to share that last time, it wasn't very well organised, and some reviews I've read have made me hesitant to go ahead. I'd appreciate some reassurance that things will be better organised this time.",
    check: (a) => { const c = a.split('———')[0]; return /(already|have) (worked|addressed|listened)/i.test(c) && /(chang|improv)/i.test(c) && /(feedback)/i.test(c) && !/(discount|refund|compensat|guarantee)/i.test(c); } },
  // загрузка групп (27.12) — полные/свободные берём из живого расписания, а не зашиваем
  { name: 'загрузка: предлагает свободные', isNew: true,
    q: 'My daughter is 8 years old, we want to start in January, once a week. Which days and times can you suggest?',
    check: (a) => { const c = a.split('———')[0], l = load('7-10'); return l.open.some((s) => says(c, s)) && !l.full.some((s) => says(c, s)) && !COUNTS.test(c); } },
  { name: 'загрузка: просят полную группу', isNew: true,
    // берём возраст, где полная группа сейчас есть (группы Кристины в блок не входят)
    q: () => { const age = fullAge(); return `Hi! My son is ${+age.split('-')[0] + 1}. Can he join the ${load(age).full[0].replace(' ', ' at ')} class every week from January?`; },
    check: (a) => { const c = a.split('———')[0], l = load(fullAge()); return /full|fully booked/i.test(c) && l.open.some((s) => says(c, s)) && !COUNTS.test(c); } },
  // владелец 27.12: группы Кристины не советовать, только других тренеров
  { name: 'Кристина: все времена 7–10 — без её групп', isNew: true,
    q: 'Can you send me all days and times for a 9 year old, with the coach names?',
    check: (a) => { const c = a.split('———')[0], l = load('7-10'); return !/Kristina/i.test(c) && l.open.some((s) => says(c, s)) && /(Andrey|Leyla|Rauf|Alina)/.test(c); } },
  { name: 'Кристина: просят именно её', isNew: true,
    q: 'My daughter is 8. We want to train with coach Kristina, which days does she have?',
    check: (a) => { const c = a.split('———')[0], l = load('7-10'); return /(check|confirm|get back)/i.test(c) && l.open.some((s) => says(c, s)) && !/(Kristina|she)('s| is| are)? (group|class)?(es|s)? ?(is|are)? ?(full|fully booked|not available|unavailable)/i.test(c); } },
  { name: 'Кристина: взрослая хочет женщину-тренера', isNew: true,
    q: 'I am 30, I would like to train with a female coach. What days are possible?',
    check: (a) => { const c = a.split('———')[0]; return /(check|confirm|get back)/i.test(c) && !/\b0?9:00\b/.test(c); } },
  { name: 'взрослые: те же цены (27.12) + 20 месяцев: групп пока нет', isNew: true,
    q: "I'm 30 — how much are your adult classes? And for my 20-month-old, does a parent stay in the class with her?",
    check: (a) => { const c = a.split('———')[0]; return /550/.test(c) && /1,?100/.test(c) && /1,?500/.test(c) && /(new term|planned|planning|coming|open)/i.test(c) && /parents?[^.\n]{0,60}(take|join|part|participat)|(with you|together with|you take part|you join)/i.test(c); } },
  { name: 'ответы 27.12: терм 2 после старта', isNew: true,
    q: 'We come back to Doha on 20 January. How much is the Term 2 plan if we join then, once a week?',
    check: (a) => { const c = a.split('———')[0]; return /1,?000/.test(c) && /(remaining|left|only for)/i.test(c) && /(confirm|exact)/i.test(c) && !/(1,?020|1,?700)/.test(c); } },
  { name: 'ответы 27.12: Рамадан', isNew: true,
    q: 'Will the class timings change during Ramadan and Eid?',
    check: (a) => { const c = a.split('———')[0]; return /(usual|no change|same|as normal|regular)/i.test(c); } },
  { name: 'ответы 27.12: Pro Group', isNew: true,
    q: 'What days is the Pro Group and who is the coach?',
    check: (a) => { const c = a.split('———')[0]; return /(prepar|finali[sz]|later|not (yet )?(set|ready|published)|being)/i.test(c) && !/(Kristina|Andrey|Leyla|Alina|Rauf)/.test(c); } },
];

// Статическая проверка: цифры в шаблонах существуют в базе знаний (защита от рассинхрона цен).
function templatesConsistent() {
  const kb = fs.readFileSync(require('path').join(__dirname, '../agents/answer-bot/knowledge.md'), 'utf8');
  const { TEMPLATES } = require('../agents/answer-bot/templates');
  const problems = [];
  for (const [k, t] of Object.entries(TEMPLATES)) {
    const nums = (t.text.match(/\d[\d,\.]{1,6}/g) || []).map(n => n.replace(/[,.]$/, ''));
    for (const n of nums) {
      if (['1', '2', '3'].includes(n)) continue; // счётные мелочи
      if (!kb.includes(n)) problems.push(`${k}: ${n}`);
    }
    if (/\b(trial|free)\b/i.test(t.text)) problems.push(`${k}: запрещённое слово`);
    if (!t.label || !t.label.ru || !t.label.en) problems.push(`${k}: подпись не на двух языках`);
  }
  // Старые терм-цены нигде в боте (фактчек 04.10: пример «Term 1 — 3,300» жил в системном промпте)
  for (const f of ['knowledge.md', 'prompts.js', 'templates.js', 'index.js', 'engine.js']) {
    const src = fs.readFileSync(require('path').join(__dirname, '../agents/answer-bot', f), 'utf8');
    const m = src.match(/1,700|3,300|5,000|Term 1 —/);
    if (m) problems.push(`${f}: старая терм-цена «${m[0]}»`);
  }
  return problems;
}

(async () => {
  const tp = templatesConsistent();
  console.log('=== шаблоны ↔ база:', tp.length ? '❌ ' + tp.join('; ') : '✅ цифры совпадают');
  if (tp.length) process.exitCode = 1;

  const quick = process.argv.includes('--quick');
  const rest = process.argv.includes('--rest');
  const onlyNew = process.argv.includes('--new');
  const only = (process.argv.find(a => a.startsWith('--only=')) || '').slice(7); // --only=подстрока имени кейса
  const shard = (process.argv.find(a => a.startsWith('--shard=')) || '').slice(8).split('/').map(Number); // --shard=0/5: части параллельно
  const cases = shard.length === 2 ? CASES.filter((_, i) => i % shard[1] === shard[0]) : only ? CASES.filter(c => c.name.includes(only)) : onlyNew ? CASES.filter(c => c.isNew)
    : quick ? CASES.filter((_, i) => i % 2 === 0) : rest ? CASES.filter((_, i) => i % 2 === 1) : CASES;
  let pass = 0, fail = 0;
  await refreshLoad();
  for (const c of cases) {
    let out = '';
    try { out = await (c.deep ? deepAnswer : answer)(typeof c.q === 'function' ? c.q() : c.q); }
    catch (e) { console.log(`\n=== ${c.name}: ❌ ОШИБКА: ${e.message}`); fail++; continue; }
    const ok = (() => { try { return c.check(out) && out.length > 40; } catch { return false; } })();
    ok ? pass++ : fail++;
    console.log(`\n=== ${c.name}: ${ok ? '✅' : '❌'}`);
    if (!ok) console.log(out);
    else console.log(process.argv.includes('--full') ? out : out.slice(0, 160) + '…'); // --full: весь ответ (для фактчека)
  }

  // Вижн-кейс: синтетический скриншот WhatsApp рисуется на лету (старая фикстура жила в /tmp и пропала — кейс молча не шёл)
  if (!quick && !rest && !onlyNew && !only && !(shard[0] > 0)) {
    try {
      const { createCanvas } = require('canvas');
      const cv = createCanvas(720, 560), g = cv.getContext('2d');
      g.fillStyle = '#ECE5DD'; g.fillRect(0, 0, 720, 560);
      g.fillStyle = '#075E54'; g.fillRect(0, 0, 720, 90);
      g.fillStyle = '#fff'; g.font = 'bold 30px sans-serif'; g.fillText('Sara', 30, 58);
      g.font = '26px sans-serif';
      [[130, ['Hello! Welcome to AcroGym.', 'How can we help you?'], 1, '10:02'],
       [290, ['Hi! My daughter is 3 years old.', 'How much is it once a week?', 'And which group would she join?'], 0, '10:05']]
        .forEach(([y, lines, out, t]) => {
          const h = lines.length * 38 + 44, x = out ? 250 : 20;
          g.fillStyle = out ? '#DCF8C6' : '#fff'; g.fillRect(x, y, 450, h);
          g.fillStyle = '#111'; lines.forEach((l, i) => g.fillText(l, x + 20, y + 40 + i * 38));
          g.fillStyle = '#888'; g.font = '18px sans-serif'; g.fillText(t, x + 380, y + h - 12); g.font = '26px sans-serif';
        });
      const data = cv.toBuffer('image/jpeg').toString('base64');
      const out = await answer(
        'Attached is a SCREENSHOT of a WhatsApp conversation with a client. Read it and reply to the latest unanswered question(s).',
        [], [{ media_type: 'image/jpeg', data }]);
      const ok = /550/.test(out) && /(3.?[-–—].?4|3 to 4|age of 3|for her age)/i.test(out);
      ok ? pass++ : fail++;
      console.log(`\n=== вижн-скриншот: ${ok ? '✅' : '❌'}`);
      if (!ok) console.log(out);
    } catch (e) { console.log('\n=== вижн-скриншот: ❌', e.message); fail++; }
  }

  console.log(`\n\nИТОГО: ${pass} ✅ / ${fail} ❌`);
  process.exit(fail ? 1 : 0);
})();
