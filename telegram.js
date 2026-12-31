 // Telegram front-end for the checkout bot. Start with: node telegram.js
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (comma-separated, optional at first run)
import './server.js';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ALLOWED = new Set((process.env.TELEGRAM_CHAT_ID || '').split(',').map((s) => s.trim()).filter(Boolean));
const PORT = process.env.PORT || 3000;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = process.env.API_KEY || '';

const tg = async (method, body = {}) => {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
};
const send = (chat, text, extra = {}) => tg('sendMessage', { chat_id: chat, text, ...extra });
const edit = (chat, id, text) => tg('editMessageText', { chat_id: chat, message_id: id, text });

async function call(path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

const money = (n) => (n == null ? '?' : `$${Number(n).toFixed(2)}`);

function fmtOrder(j) {
  if (j.ok) return [`✅ Order placed`, `Total: ${money(j.total)}`, `Draft: ${j.draftUUID}`].join('\n');
  const trail = (j.trail || []).map((t) => `· ${t.op}${t.total != null ? ' ' + money(t.total) : ''}${t.err ? ' ' + t.err : ''}`).join('\n');
  return [`❌ ${j.error || 'failed'}`, j.draftUUID ? `Draft: ${j.draftUUID}` : '', trail, j.hint ? `⚠️ ${j.hint}` : ''].filter(Boolean).join('\n');
}

const HELP = ['Commands:', '/order <cartUUID> [expectedTotal] [tip]', '/balance', '/topup [amount]', '/health', '/id'].join('\n');

async function handle(msg) {
  const chat = msg.chat.id;
  const text = (msg.text || '').trim();
  if (!text) return;
  const [cmdRaw, ...args] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/^\//, '').split('@')[0];

  if (!ALLOWED.has(String(chat))) {
    await send(chat, `chat id: ${chat}\nAdd it to TELEGRAM_CHAT_ID on Railway to enable commands.`);
    return;
  }
  if (cmd === 'start' || cmd === 'help') return send(chat, HELP);
  if (cmd === 'id') return send(chat, `chat id: ${chat}`);

  if (cmd === 'health') {
    const { json } = await call('/health');
    return send(chat, Object.entries(json.configured || {}).map(([k, v]) => `${v ? '✅' : '❌'} ${k}`).join('\n') || JSON.stringify(json));
  }
  if (cmd === 'balance') {
    const { json } = await call('/balance');
    return send(chat, `Balance: ${money(json.balance)}${json.low ? ' ⚠️ low — /topup' : ''}\nOrders: ${(json.orders || []).length}`);
  }
  if (cmd === 'topup') {
    const amount = args[0] ? Number(args[0]) : undefined;
    const sent = await send(chat, `⏳ Topping up ${amount ? money(amount) : ''}…`);
    const { json } = await call('/topup', { amount });
    const out = json.ok ? `✅ Topped up ${money(json.amount)}\nBalance: ${money(json.balance)}` : `❌ ${json.error}`;
    return edit(chat, sent.result?.message_id, out);
  }
  if (cmd === 'order') {
    const [cartUUID, expectedTotal, tip] = args;
    if (!cartUUID) return send(chat, 'Usage: /order <cartUUID> [expectedTotal] [tip]');
    const sent = await send(chat, '⏳ Submitting…');
    const { json } = await call('/order', {
      cartUUID,
      expectedTotal: expectedTotal != null ? Number(expectedTotal) : undefined,
      tip: tip != null ? Number(tip) : 0,
    });
    return edit(chat, sent.result?.message_id, fmtOrder(json));
  }
  return send(chat, HELP);
}

async function main() {
  await tg('deleteWebhook', { drop_pending_updates: false });
  for (let i = 0; i < 20; i++) {
    try { await fetch(`${BASE}/health`); break; } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
  console.log('telegram polling on');
  let offset = 0;
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        if (u.message) handle(u.message).catch((e) => console.error('handle', e.message));
      }
    } catch (e) {
      console.error('poll', e.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

if (TOKEN) main();
else console.log('TELEGRAM_BOT_TOKEN not set — telegram bot disabled (HTTP API still up)');
