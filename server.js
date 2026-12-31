// createDraftOrderV1 -> updateDraftOrder -> submitOrder, env-driven
import express from 'express';

const cfg = {
  base: process.env.UBER_API_BASE || 'https://www.ubereats.com',
  cookie: process.env.UBER_COOKIE || '',
  csrf: process.env.UBER_CSRF || '',
  clientName: process.env.UBER_CLIENT_NAME || 'eats',
  clientVersion: process.env.UBER_CLIENT_VERSION || '',
  ua: process.env.UBER_UA || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  deviceId: process.env.UBER_DEVICE_ID || 'superbot-checkout-1',
  cashProfile: process.env.UBER_CASH_PROFILE_ID || '',
  backupProfile: process.env.UBER_BACKUP_PROFILE_ID || '',
  topupProfile: process.env.UBER_TOPUP_PROFILE_ID || process.env.UBER_BACKUP_PROFILE_ID || '',
  topupOp: process.env.UBER_TOPUP_OP || '',
  totalPath: process.env.UBER_TOTAL_PATH || '',
  apiKey: process.env.API_KEY || '',
  topupAmount: Number(process.env.TOPUP_AMOUNT || 40),
  lowTrigger: Number(process.env.LOW_BALANCE_TRIGGER || 25),
  startBalance: Number(process.env.UBER_CASH_START || 0),
  port: Number(process.env.PORT || 3000),
};

const csrf = cfg.csrf || (cfg.cookie.match(/csrftoken=([^;]+)/) || [])[1] || '';
const unwrap = (j) => (j && typeof j === 'object' && j.data !== undefined ? j.data : j);
const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);

function findTotal(ui) {
  if (cfg.totalPath) { const v = getPath(ui, cfg.totalPath); return typeof v === 'number' ? v : Number(v) || null; }
  const c = [];
  JSON.stringify(ui, (k, v) => {
    if (v && typeof v === 'object' && /total/i.test(k) && typeof v.amount === 'number') c.push(v.amount / 100);
    if (typeof v === 'number' && /total(Pric|Amt|Amount)?$/i.test(k) && v > 100) c.push(v / 100);
    return v;
  });
  return c.length ? Math.max(...c) : null;
}

async function uber(op, body = {}) {
  const res = await fetch(`${cfg.base}/_p/api/${op}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: '*/*',
      'x-csrf-token': csrf, 'x-uber-client-name': cfg.clientName,
      'x-uber-client-version': cfg.clientVersion, 'x-uber-device-id': cfg.deviceId,
      'x-requested-with': 'XMLHttpRequest', origin: cfg.base, referer: `${cfg.base}/`,
      cookie: cfg.cookie, 'user-agent': cfg.ua,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) { const e = new Error(`uber ${op} -> ${res.status}`); e.status = res.status; e.body = json; throw e; }
  return unwrap(json);
}

const draftIdOf = (d) => d?.draftOrder?.uuid || d?.draftOrderUUID || d?.uuid || null;
const ledger = { balance: cfg.startBalance, topups: [], orders: [] };
const locks = new Map();

const app = express();
app.use(express.json({ limit: '1mb' }));
const auth = (req, res, next) => (!cfg.apiKey || req.get('x-api-key') === cfg.apiKey ? next() : res.status(401).json({ error: 'bad x-api-key' }));

app.get('/health', (_req, res) => res.json({ ok: true, configured: {
  cookie: !!cfg.cookie, csrf: !!csrf, clientVersion: !!cfg.clientVersion,
  cashProfile: !!cfg.cashProfile, backupProfile: !!cfg.backupProfile,
  topupOp: !!cfg.topupOp, apiKey: !!cfg.apiKey,
}}));

app.get('/balance', auth, (_req, res) => res.json({ ...ledger, low: ledger.balance < cfg.lowTrigger }));

app.post('/topup', auth, async (req, res) => {
  if (!cfg.topupOp || !cfg.topupProfile) return res.status(400).json({ error: 'set UBER_TOPUP_OP + UBER_TOPUP_PROFILE_ID' });
  const amount = Number(req.body.amount || cfg.topupAmount);
  try {
    const out = await uber(cfg.topupOp, { paymentProfileId: cfg.topupProfile, amount });
    ledger.balance += amount;
    ledger.topups.push({ amount, at: new Date().toISOString(), ok: true });
    res.json({ ok: true, amount, balance: ledger.balance, out });
  } catch (e) {
    ledger.topups.push({ amount, at: new Date().toISOString(), ok: false, status: e.status, body: e.body });
    res.status(502).json({ ok: false, error: e.message, body: e.body });
  }
});

app.post('/order', auth, async (req, res) => {
  const { cartUUID, tip = 0, expectedTotal, paymentProfileId } = req.body || {};
  if (!cartUUID) return res.status(400).json({ error: 'cartUUID required' });
  const key = req.body.key || cartUUID;
  const ex = locks.get(key);
  if (ex?.state === 'done') return res.json({ ok: true, cached: true, ...ex.result });
  if (ex?.state === 'submitting') return res.status(409).json({ error: 'already submitting for this key' });
  locks.set(key, { state: 'submitting' });

  const trail = []; let draftUUID = null;
  try {
    const d = await uber('createDraftOrderV1', { cartUUID });
    draftUUID = draftIdOf(d);
    if (!draftUUID) throw new Error('no draftOrder.uuid in createDraftOrderV1 response');
    trail.push({ op: 'createDraftOrderV1', draftUUID });

    let ui = null;
    try { ui = await uber('getCheckoutUiV1', { draftOrderUUID: draftUUID }); trail.push({ op: 'getCheckoutUiV1', total: findTotal(ui) }); }
    catch (e) { trail.push({ op: 'getCheckoutUiV1', err: e.message }); }

    const total = ui ? findTotal(ui) : null;
    if (expectedTotal != null && total != null && Math.abs(total - Number(expectedTotal)) > 0.01)
      throw Object.assign(new Error(`total moved: approved ${expectedTotal}, checkout ${total}`), { status: 409, body: { trail } });

    const primary = paymentProfileId || cfg.cashProfile;
    if (!primary) throw new Error('no payment profile: set UBER_CASH_PROFILE_ID');
    const setPay = (pid) => uber('updateDraftOrder', { draftOrderUUID: draftUUID, paymentProfileId: pid, tip, credits: [] });
    try { await setPay(primary); trail.push({ op: 'updateDraftOrder', profile: primary }); }
    catch (e) {
      if (!cfg.backupProfile) throw e;
      await setPay(cfg.backupProfile); trail.push({ op: 'updateDraftOrder', profile: cfg.backupProfile, retry: true });
    }

    const out = await uber('submitOrder', { draftOrderUUID: draftUUID });
    trail.push({ op: 'submitOrder', ok: true });

    const spent = total != null ? total : Number(expectedTotal) || 0;
    ledger.balance -= spent;
    const result = { ok: true, draftUUID, total, out, trail };
    ledger.orders.push({ key, draftUUID, total: spent, at: new Date().toISOString(), ok: true });
    locks.set(key, { state: 'done', result });
    res.json(result);
  } catch (e) {
    locks.delete(key);
    ledger.orders.push({ key, draftUUID, at: new Date().toISOString(), ok: false, error: e.message });
    res.status(e.status && e.status < 500 ? e.status : 502).json({ ok: false, error: e.message, draftUUID, body: e.body, trail,
      hint: draftUUID ? 'draft may still be open — check the Uber app before retrying' : undefined });
  }
});

app.listen(cfg.port, () => console.log(`uber-checkout-bot on :${cfg.port}`));
