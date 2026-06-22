#!/usr/bin/env node
/**
 * Load test the Mailvoidr Send API.
 *
 * Usage:
 *   API_KEY=mvdr_live_... API_URL=http://127.0.0.1:8000/api/v1/mail/send \
 *     node scripts/load-test-api.mjs --count 50 --concurrency 5
 *
 * Requires a running Laravel app, queue worker, and Express outbound relay.
 */

const args = process.argv.slice(2);

function readArg(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1]) return fallback;
  return args[index + 1];
}

const apiKey = process.env.API_KEY;
const apiUrl = process.env.API_URL ?? 'http://127.0.0.1:8000/api/v1/mail/send';
const count = Number(readArg('--count', '20'));
const concurrency = Number(readArg('--concurrency', '5'));
const from = readArg('--from', 'loadtest@mailvoidr.com');

if (!apiKey) {
  console.error('Set API_KEY (mvdr_live_...)');
  process.exit(1);
}

const payload = {
  from,
  to: ['loadtest-recipient@example.com'],
  subject: 'Mailvoidr API load test',
  text: `Load test at ${new Date().toISOString()}`,
};

let completed = 0;
let succeeded = 0;
let failed = 0;
let index = 0;
const latencies = [];

async function sendOnce(requestId) {
  const started = Date.now();

  try {
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        ...payload,
        subject: `${payload.subject} #${requestId}`,
      }),
    });

    const elapsed = Date.now() - started;
    latencies.push(elapsed);

    if (response.status === 202) {
      succeeded += 1;
    } else {
      failed += 1;
      const body = await response.text();
      console.error(`#${requestId} HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
  } catch (error) {
    failed += 1;
    console.error(`#${requestId} error:`, error.message);
  } finally {
    completed += 1;
  }
}

async function worker() {
  while (index < count) {
    const requestId = ++index;
    await sendOnce(requestId);
  }
}

const startedAt = Date.now();
await Promise.all(Array.from({ length: concurrency }, () => worker()));
const totalMs = Date.now() - startedAt;

latencies.sort((a, b) => a - b);
const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;

console.log('');
console.log('Load test complete');
console.log(`Requests: ${count}`);
console.log(`Concurrency: ${concurrency}`);
console.log(`Succeeded (202): ${succeeded}`);
console.log(`Failed: ${failed}`);
console.log(`Duration: ${totalMs}ms (${(count / (totalMs / 1000)).toFixed(1)} req/s)`);
console.log(`Latency p50: ${p50}ms, p95: ${p95}ms`);

process.exit(failed > 0 ? 1 : 0);
