/* 10.12 владелец: «К смс доступ у тебя есть, otp считывать, карту я дам» — агент сам оплачивает заявку UDST.
 * Рамки (озвучены владельцу): только UDST, только QAR 100 за час, только часы, которые он заказал.
 * Путь: reservation_details → «Make online payment» → FalconPay (CREDIT CARD) → Mastercard Hosted Checkout (поля карты в iframe)
 * → 3-D Secure QNB: сначала просит подтвердить в приложении QNB, владелец: «ты запрашивай дальше OTP» → код из SMS QNB
 * (Джарвис на телефоне пересылает SMS в ~/acrogym/data/spend.db, таблица sms, ≈0,6 с). Перед вводом сверяем Amount 100.00.
 *   node agents/tennis/udst-pay.js <reservation_id> [--dry]   --dry: заполнить карту и остановиться ДО кнопки Pay
 * Карта: ~/acrogym/.secrets/udst-card.json (600, пишет ~/bin/udst-card-set). Номер/CVV в лог и на скриншоты не попадают
 * (скриншоты только до ввода карты и на шаге 3DS, где банк показывает маску). */
'use strict';
const fs = require('fs'), { DatabaseSync } = require('node:sqlite');
const { chromium } = require('/home/admin/acrogym-design-system/.ds-sync/node_modules/playwright');
const ROOT = __dirname + '/../..', SESSION = ROOT + '/.secrets/udst-state.json', CARD = ROOT + '/.secrets/udst-card.json';
const SHOTS = '/home/admin/work/udst-pay', PRICE = '100.00';
const log = (...a) => console.log(new Date().toISOString(), '[udst-pay]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* код 3DS из SMS QNB: «… Amount: 100.00 QAR Merchant: X Card: 4…XXXXXXX113  123456 is your 3D secure One Time Password (OTP)» */
function otpFrom(body, since, ts) {
  if (ts < since || !/3D secure/i.test(body) || !new RegExp('Amount:\\s*' + PRICE.replace('.', '\\.') + '\\s*QAR', 'i').test(body)) return null;
  const m = body.match(/(\d{4,8})\s+is your 3D secure/i);
  return m ? m[1] : null;
}
function otp(since) {
  const db = new DatabaseSync(ROOT + '/data/spend.db', { readOnly: true });
  try { for (const r of db.prepare("select body, ts from sms where body like '%3D secure%' and ts > ? order by ts desc limit 5").all(since - 5000)) { const c = otpFrom(r.body, since - 5000, r.ts); if (c) return { code: c, merchant: (r.body.match(/Merchant:\s*(.+?)\s+Card:/) || [])[1] }; } return null; }
  finally { db.close(); }
}

/* 20.12: первый снимок после «Pay» (3ds-1) захватывал ещё не убранную форму с номером карты, сроком и CVV — такие файлы лежали в ~/work/udst-pay с 11.12.
   После начала ввода карты снимаем экран, только когда полей карты на странице уже нет (не смогли проверить — не снимаем) */
let cardIn = false;
const cardShown = (p) => p.locator('iframe[src*="/role/"]').evaluateAll((es) => es.some((e) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; })).catch(() => true);
async function shot(p, name) { try { if (cardIn && await cardShown(p)) return; fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 }); await p.screenshot({ path: `${SHOTS}/${Date.now()}-${name}.png`, fullPage: true }); } catch {} }
const frameBy = (p, role) => p.frames().find((f) => f.url().includes(`/role/${role}/`));
async function fillField(p, role, v) {
  let f; for (const end = Date.now() + 30000; !(f = frameBy(p, role)) && Date.now() < end;) await sleep(300); /* 20.12: шлюз показывал «Configuring…» дольше 1,5 с — рамки поля ещё не было, оплата падала сразу («нет поля nameOnCard», R20783669); теперь ждём до 30 с */
  if (!f) throw new Error('нет поля ' + role);
  const i = f.locator('input:not(.sr-only):not([aria-hidden=true])').first(); await i.click(); await i.fill(v);
}
/* всё видимое кликабельное и поля ввода во всех фреймах (для шага 3DS, разметку банка заранее не знаем) */
async function controls(p) {
  const out = [];
  for (const f of p.frames()) {
    if (/\/role\//.test(f.url())) continue;
    /* метим элементы data-ag, чтобы кликнуть ровно тот, что видели (порядковый номер у Playwright-фильтра видимости может не совпасть) */
    const xs = await f.$$eval('button,a,input,[role=button],label', (es) => es.map((e, i) => { e.setAttribute('data-ag', i); const r = e.getBoundingClientRect(), cs = getComputedStyle(e);
      return { i, vis: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none', tag: e.tagName, type: e.type || '', text: (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().slice(0, 60) }; }).filter((x) => x.vis)).catch(() => []);
    for (const x of xs) out.push({ ...x, f, el: () => f.locator(`[data-ag="${x.i}"]`) });
  }
  return out;
}

/* 21.12 владелец: «Сразу нажимай на кнопку отправить OTP, зачем ждать». Экран QNB: «…confirm the payment with One-Time-Password (OTP) please click HERE» —
   ссылка «HERE» сразу шлёт SMS-код (раньше ждали кнопку «Show OTP code», она появляется через 5 мин 10 с).
   Каждую кнопку жмём один раз (clicked); пока нет поля для кода — ищем следующую, так что «Show OTP code» остаётся запасным путём. */
const SWITCH = /\b(otp|sms)\b|one[ -]?time|text message|alternative|other (method|way|option)|another (method|way|option)|send (me )?(a |the )?code|code instead/i;
async function pickSwitch(cs, clicked) {
  if (cs.some((c) => c.tag === 'INPUT' && /^(text|tel|number|password)$/.test(c.type))) return null;
  const ok = (c) => c.tag !== 'INPUT' && !clicked.has(c.text) && !/cancel|card/i.test(c.text);
  for (const c of cs) if (ok(c) && /^\s*(click\s+)?here\s*$/i.test(c.text) && /one[ -]?time|\bOTP\b/i.test(await c.f.innerText('body').catch(() => ''))) return c;
  return cs.find((c) => ok(c) && SWITCH.test(c.text)) || null;
}

/* 20.12 19:21: сайт UDST один раз отдал страницу брони без самого блока (оплаченная R20783669 → «не теннис или цена»); 4 загрузки подряд после этого были нормальные.
   Ждём блок брони до 15 с, не появился — открываем ещё раз. Возвращаем текст страницы (может остаться без блока — решает вызывающий) */
const BLOCK = /Resource:|timed out|no longer valid/i;
async function openRes(p, url) {
  for (let k = 0; k < 2; k++) {
    await p.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    if (await p.waitForFunction(() => /Resource:|timed out|no longer valid/i.test(document.body.innerText), null, { timeout: 15000 }).then(() => true, () => false)) break;
  }
  return p.innerText('body');
}
async function pay(res, dry) {
  const card = JSON.parse(fs.readFileSync(CARD, 'utf8')); cardIn = false;
  const b = await chromium.launch(); let p, pressed = false; /* pressed: Pay уже нажата — после этого повторять оплату автоматически нельзя */
  try {
    const ctx = await b.newContext({ storageState: SESSION }); p = await ctx.newPage();
    const RS = (fs.readFileSync(ROOT + '/data/udst.json', 'utf8').match(/user_id=\d+&ppp_rs=[0-9a-f]+/) || [])[0];
    const details = `https://udstsport.udst.edu.qa/booking?calendar=56012&custom-language=EN&mode=reservation_details&reservation_id=${res}&${RS}`;
    const t = await openRes(p, details);
    if (!BLOCK.test(t)) throw new Error('страница брони не открылась (нет блока брони)'); /* сбой сайта, а не «не та бронь»: это исключение ДО Pay — autopay повторит один раз */
    if (/timed out|no longer valid/i.test(t)) return { ok: false, why: 'expired' };
    if (/Payments:\s*QAR\s*[1-9]/i.test(t)) return { ok: true, card: card.number.slice(-4), why: 'already paid' };
    if (!/Outdoor Tennis Courts/i.test(t) || !new RegExp('Price:\\s*QAR\\s*' + PRICE.replace('.', '\\.')).test(t)) return { ok: false, why: 'не теннис или цена не QAR ' + PRICE };
    await Promise.all([p.waitForLoadState('networkidle').catch(() => {}), p.getByText(/make online payment/i).first().click()]);
    await p.waitForSelector('#cntBtn', { timeout: 60000 });
    if (!/QAR\s*100\.00/.test(await p.innerText('body'))) return { ok: false, why: 'FalconPay: сумма не QAR 100.00' };
    /* 10.12: FalconPay иногда не переходит на шлюз после «Pay» (1 из 3 сухих прогонов) — повторяем; до ввода карты это безопасно */
    for (let k = 1; ; k++) {
      await p.click('label[for=credit]');
      const ok = await Promise.all([p.waitForURL(/ap-gateway\.mastercard\.com/, { timeout: 30000, waitUntil: 'commit' }).then(() => true, () => false), p.click('#cntBtn').catch(() => {})]).then((x) => x[0]);
      if (ok) break;
      if (k === 3) throw new Error('FalconPay не открыл шлюз Mastercard за 3 попытки');
      log(res, 'FalconPay не перешёл на шлюз, попытка', k + 1); await shot(p, 'falcon-retry');
      if (!/FalconPay/i.test(p.url())) throw new Error('после Pay неожиданная страница ' + p.url().slice(0, 80));
    }
    await p.waitForSelector('#paymentMethodCardBtn', { timeout: 60000 });
    if (!/100\.00/.test(await p.innerText('body'))) return { ok: false, why: 'шлюз: сумма не 100.00' };
    await shot(p, 'checkout');
    await p.click('#paymentMethodCardBtn');
    await p.waitForFunction(() => document.querySelectorAll('iframe[src*="/role/number/"]').length > 0, null, { timeout: 30000 });
    await sleep(1500);
    cardIn = true; /* с этого места на странице данные карты — см. shot() */
    await fillField(p, 'nameOnCard', card.name);
    await fillField(p, 'number', card.number);
    await fillField(p, 'expiryMonth', card.exp.slice(0, 2));
    await fillField(p, 'expiryYear', card.exp.slice(3));
    await fillField(p, 'securityCode', card.cvv);
    await sleep(1000);
    const enabled = await p.isEnabled('#pay-button');
    if (dry) return { ok: true, why: 'dry: карта заполнена, Pay ' + (enabled ? 'активна' : 'НЕ активна') + ' — не жал' };
    if (!enabled) return { ok: false, why: 'кнопка Pay не активна после ввода карты' };
    const since = Date.now(); pressed = true;
    await p.click('#pay-button');
    log(res, 'Pay нажата, жду 3DS');
    let asked = false, typed = false, n = 0; const clicked = new Set();
    for (const end = Date.now() + 8 * 60e3; Date.now() < end; await sleep(3000)) { /* 20.12: было 6 мин — банк даёт «Show OTP code» только через 5 мин 10 с, код вводили на 5:26–5:34; SMS с задержкой в полминуты уже не успевала */
      const u = p.url();
      if (/\.udst\.edu\.qa\//i.test(u)) break; /* вернулись на UDST — банк закончил */
      if (/declined|unsuccessful|not authori[sz]ed|payment failed|transaction failed/i.test(await p.innerText('body').catch(() => ''))) { await shot(p, 'declined'); break; }
      if (n++ % 5 === 0) await shot(p, '3ds-' + n);
      const cs = await controls(p);
      if (!typed) { /* экран QNB «подтвердите в приложении» → переход на SMS-код (HERE сразу, «Show OTP code» — запасной) */
        const sw = await pickSwitch(cs, clicked);
        if (sw) { log(res, '3DS: жму «' + sw.text + '»'); clicked.add(sw.text); await sw.el().click().catch((e) => log('клик не прошёл', e.message)); asked = true; continue; }
      }
      const box = cs.find((c) => c.tag === 'INPUT' && /^(text|tel|number|password)$/.test(c.type));
      const code = box && !typed && otp(since);
      if (code) {
        log(res, `3DS: код из SMS (мерчант ${code.merchant || '?'}) — ввожу`);
        const inp = box.el();
        await inp.fill(code.code);
        const go = cs.find((c) => c.f === box.f && ((c.tag !== 'INPUT' && /\b(submit|confirm|verify|continue|proceed|pay|ok|next)\b/i.test(c.text) && !/cancel|resend|back/i.test(c.text)) || (c.tag === 'INPUT' && c.type === 'submit')));
        if (go) await go.el().click(); else await inp.press('Enter');
        typed = true; await shot(p, '3ds-sent');
      }
    }
    await sleep(5000);
    const after = await openRes(p, details), paid = /Payments:\s*QAR\s*100/i.test(after);
    await ctx.storageState({ path: SESSION }); fs.chmodSync(SESSION, 0o600);
    return { ok: paid, card: card.number.slice(-4), why: paid ? 'оплачено' : `не оплачено (3DS: переключение ${asked ? 'нажато' : 'не нашёл'}, код ${typed ? 'введён' : 'не введён'})` };
  } catch (e) { try { e.pressed = pressed; } catch {} if (p) { await shot(p, 'error'); log(res, 'ошибка на', p.url().slice(0, 90)); } throw e; } finally { await b.close(); }
}

if (require.main === module) {
  const a = process.argv.slice(2);
  if (a.includes('--selftest')) {
    const A = require('assert'), body = 'Please ensure that you recognize the below amount and merchant before using the OTP   Amount: 100.00 QAR Merchant: UDST Card: 4XXXXXXX113  482913 is your 3D secure One Time Password (OTP).';
    A.equal(otpFrom(body, 0, 10), '482913'); A.equal(otpFrom(body.replace('100.00', '313.00'), 0, 10), null); A.equal(otpFrom(body, 20, 10), null);
    A.equal(otpFrom('Fawran transfer OTP 1234 is your code', 0, 10), null);
    console.log('selftest ok'); process.exit(0);
  }
  const res = (a.find((x) => /^R?\d{6,}$/.test(x)) || '').replace(/^R/, '');
  if (!res) { console.error('usage: udst-pay.js <reservation_id> [--dry]'); process.exit(2); }
  pay(res, a.includes('--dry')).then((r) => { log('R' + res, JSON.stringify(r)); process.exit(r.ok ? 0 : 1); }, (e) => { log('R' + res, 'ошибка', String(e.message).split('\n')[0]); process.exit(1); }); /* 20.12: только первая строка — в «Call log» ошибки Playwright может оказаться набранное в поле значение */
}
module.exports = { pay, otpFrom, pickSwitch, controls };
