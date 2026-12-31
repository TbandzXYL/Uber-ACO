
import './server.js';

// Configuration
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ALLOWED = new Set(
  (process.env.TELEGRAM_CHAT_ID || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);

const PORT = process.env.PORT || 3000;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = process.env.API_KEY || '';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Telegram API with proper error detection
const tg = async (method, body = {}) => {
  if (!TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is missing');

  const response = await fetch(
    `https://api.telegram.org/bot${TOKEN}/${method}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(40000)
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data.ok) {
    const error = new Error(
      `Telegram ${method} failed: ${data.description || response.status}`
    );
    error.code = data.error_code || response.status;
    throw error;
  }

  return data;
};

const send = (chat, text, extra = {}) =>
  tg('sendMessage', {
    chat_id: chat,
    text,
    ...extra
  });

const edit = (chat, id, text) => {
  if (!id) return Promise.resolve(null);

  return tg('editMessageText', {
    chat_id: chat,
    message_id: id,
    text
  });
};

// Local checkout API
async function call(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': KEY
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120000)
  });

  const json = await response.json().catch(() => ({}));

  return {
    status: response.status,
    json
  };
}

const money = n =>
  n == null ? '?' : `$${Number(n).toFixed(2)}`;

function fmtOrder(j) {
  if (j.ok) {
    return [
      '✅ Order placed',
      `Total: ${money(j.total)}`,
      `Draft: ${j.draftUUID}`
    ].join('\n');
  }

  const trail = (j.trail || [])
    .map(t =>
      `· ${t.op}${t.total != null ? ' ' + money(t.total) : ''}${t.err ? ' ' + t.err : ''}`
    )
    .join('\n');

  return [
    `❌ ${j.error || 'failed'}`,
    j.draftUUID ? `Draft: ${j.draftUUID}` : '',
    trail,
    j.hint ? `⚠️ ${j.hint}` : ''
  ].filter(Boolean).join('\n');
}

const HELP = [
  'Commands:',
  '/order <cartUUID> [expectedTotal] [tip]',
  '/balance',
  '/topup [amount]',
  '/health',
  '/id'
].join('\n');

// Command handler
async function handle(msg) {
  const chat = msg.chat.id;
  const text = (msg.text || '').trim();

  if (!text) return;

  const [cmdRaw, ...args] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/^\//, '').split('@')[0];

  if (!ALLOWED.has(String(chat))) {
    await send(
      chat,
      `chat id: ${chat}\nAdd it to TELEGRAM_CHAT_ID on Railway to enable commands.`
    );
    return;
  }

  if (cmd === 'start' || cmd === 'help') {
    return send(chat, HELP);
  }

  if (cmd === 'id') {
    return send(chat, `chat id: ${chat}`);
  }

  if (cmd === 'health') {
    const { json } = await call('/health');

    return send(
      chat,
      Object.entries(json.configured || {})
        .map(([k, v]) => `${v ? '✅' : '❌'} ${k}`)
        .join('\n') || JSON.stringify(json)
    );
  }

  if (cmd === 'balance') {
    const { json } = await call('/balance');

    return send(
      chat,
      `Balance: ${money(json.balance)}${json.low ? ' ⚠️ low — /topup' : ''}\nOrders: ${(json.orders || []).length}`
    );
  }

  if (cmd === 'topup') {
    const amount = args[0] ? Number(args[0]) : undefined;

    if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) {
      return send(chat, 'Invalid topup amount.');
    }

    const sent = await send(
      chat,
      `⏳ Topping up ${amount ? money(amount) : ''}…`
    );

    const { json } = await call('/topup', { amount });

    const out = json.ok
      ? `✅ Topped up ${money(json.amount)}\nBalance: ${money(json.balance)}`
      : `❌ ${json.error || 'Topup failed'}`;

    return edit(chat, sent.result?.message_id, out);
  }

  if (cmd === 'order') {
    const [cartUUID, expectedTotal, tip] = args;

    if (!cartUUID) {
      return send(chat, 'Usage: /order <cartUUID> [expectedTotal] [tip]');
    }

    if (
      (expectedTotal !== undefined && (!Number.isFinite(Number(expectedTotal)) || Number(expectedTotal) <= 0)) ||
      (tip !== undefined && (!Number.isFinite(Number(tip)) || Number(tip) < 0))
    ) {
      return send(chat, 'Invalid total or tip amount.');
    }

    const sent = await send(chat, '⏳ Submitting…');

    const { json } = await call('/order', {
      cartUUID,
      expectedTotal: expectedTotal != null ? Number(expectedTotal) : undefined,
      tip: tip != null ? Number(tip) : 0
    });

    return edit(chat, sent.result?.message_id, fmtOrder(json));
  }

  return send(chat, HELP);
}

// Wait for Express to become available
async function waitForApi() {
  for (let i = 0; i < 30; i++) {
    try {
      const response = await fetch(`${BASE}/health`, {
        signal: AbortSignal.timeout(3000)
      });

      if (response.ok) {
        console.log('Express API is ready.');
        return;
      }
    } catch {}

    await sleep(500);
  }

  throw new Error('Express API did not become ready.');
}

// Telegram polling
async function main() {
  if (!TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing from Railway variables.');
  }

  console.log('Starting Uber checkout bot...');

  await waitForApi();

  const me = await tg('getMe');

  console.log(`Telegram connected as @${me.result.username}`);

  await tg('deleteWebhook', {
    drop_pending_updates: false
  });

  console.log('Telegram webhook cleared. Starting polling...');

  let offset = 0;

  while (true) {
    try {
      const response = await tg('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message']
      });

      for (const update of response.result || []) {
        offset = update.update_id + 1;

        if (update.message) {
          handle(update.message).catch(error => {
            console.error('Command handler error:', error.message);
          });
        }
      }
    } catch (error) {
      console.error('Telegram polling error:', error.message);

      if (error.code === 409) {
        console.error(
          'Another Telegram bot instance is polling this token. Stop the duplicate deployment.'
        );
        process.exit(1);
      }

      await sleep(3000);
    }
  }
}

main().catch(error => {
  console.error('FATAL BOT STARTUP ERROR:', error.message);
  process.exit(1);
});
