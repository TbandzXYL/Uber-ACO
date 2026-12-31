import fs from 'node:fs';
const har = JSON.parse(fs.readFileSync(process.argv[2] || 'save.har', 'utf8'));
const entries = har.log.entries.filter((e) => e.request.url.includes('/_p/api/'));
if (!entries.length) { console.error('no /_p/api/ calls in this HAR'); process.exit(1); }

console.log('OPS SEEN:');
for (const e of entries) console.log(' ', e.request.url.split('/_p/api/')[1].split('?')[0], '->', e.response?.status,
  e.request.postData?.text?.slice(0, 200) || '');

const t = entries.find((e) => /submitOrder|updateDraftOrder|getCheckoutUiV1/.test(e.request.url)) || entries[0];
const h = Object.fromEntries((t.request.headers || []).map((x) => [x.name.toLowerCase(), x.value]));
const cookie = h.cookie || '';
console.log('\n--- Railway Variables ---');
console.log(`UBER_COOKIE=${cookie}`);
console.log(`UBER_CSRF=${(cookie.match(/csrftoken=([^;]+)/) || [])[1] || h['x-csrf-token'] || ''}`);
console.log(`UBER_CLIENT_NAME=${h['x-uber-client-name'] || 'eats'}`);
console.log(`UBER_CLIENT_VERSION=${h['x-uber-client-version'] || ''}`);
console.log(`UBER_UA=${h['user-agent'] || ''}`);
console.log(`UBER_DEVICE_ID=${h['x-uber-device-id'] || 'superbot-checkout-1'}`);
const b = entries.find((e) => e.request.url.includes('updateDraftOrder'))?.request.postData?.text;
if (b) console.log('\n--- updateDraftOrder body (grab paymentProfileId) ---\n' + b);
