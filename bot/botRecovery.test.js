import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRecovery } from './botRecovery.js';

const options = { waits: [0, 0], ms: 50, warn: () => {} };
const timeout = { error: { message: 'TimeoutError: fetch timeout na 25s' } };
const ok = { data: [1], error: null };
const active = () => true;

test('team reads retry timeout and gateway response with fresh signals', async () => {
  const signals = [];
  const results = [timeout, { status: 524, error: { message: '<html>gateway</html>' } }, ok];
  const result = await createRecovery(options).read('profiles', signal => {
    signals.push(signal); return results.shift();
  }, active);
  assert.deepEqual(result, ok);
  assert.equal(new Set(signals).size, 3);
});
test('deadline aborts hung request and allows one fresh successful read', async () => {
  let first;
  const result = await createRecovery(options).read('user_roles', signal => {
    if (first) return ok;
    first = signal; return new Promise(() => {});
  }, active);
  assert.equal(first.aborted, true);
  assert.deepEqual(result, ok);
});
test('403 never retries, even for Cloudflare HTML; raw response stays private', async () => {
  let n = 0;
  const result = await createRecovery(options).read('profiles', () => {
    n++; return { status: 403, error: { message: 'Cloudflare <html>private' } };
  }, active);
  assert.equal(n, 1); assert.equal(result.error.message, 'HTTP 403');
});
test('bounded outage, no false empty data', async () => {
  let n = 0;
  const result = await createRecovery(options).read('memberships', () => {
    n++; throw new TypeError('fetch failed');
  }, active);
  assert.equal(n, 3); assert.ok(result.error); assert.equal(result.data, null);
});
function client(results, calls) {
  return { from(table) {
    assert.equal(table, 'discord_link_tokens');
    let op, filter;
    return {
      delete() { op = 'delete'; return this; },
      select(_, opts) { assert.deepEqual(opts, { count: 'exact', head: true }); op = 'count'; return this; },
      or(value) { filter = value; return this; },
      abortSignal(signal) { calls.push({ op, filter, signal }); return results.shift(); },
    };
  } };
}
for (const [label, replies, expected, success] of [
  ['already applied', [timeout, { count: 0 }], ['delete','count'], true],
  ['still pending', [timeout, { count: 2 }, ok], ['delete','count','delete'], true],
  ['unknown count', [timeout, { count: null }], ['delete','count'], false],
  ['check unavailable', [timeout, timeout, timeout, timeout], ['delete','count','count','count'], false],
  ['denied', [{ status: 403, error: { message: 'denied' } }], ['delete'], false],
]) test(`token cleanup: ${label}`, async () => {
  const calls = [];
  const result = await createRecovery(options).cleanup(client(replies, calls), active);
  assert.deepEqual(calls.map(c => c.op), expected);
  assert.equal(new Set(calls.map(c => c.filter)).size, 1);
  assert.match(calls[0].filter, /^used\.eq\.true,expires_at\.lt\.\d{4}-/);
  assert.equal(!result.error, success);
});
test('stale job cannot retry a delete', async () => {
  const calls = [];
  await createRecovery(options).cleanup(client([timeout, {count: 1}, ok], calls), () => calls.length < 2);
  assert.deepEqual(calls.map(c => c.op), ['delete','count']);
});
test('real cron paths use recovery', () => {
  const code = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  for (const name of ['profiles','memberships','user_roles']) assert.ok(code.includes(`recovery.read('${name}',`));
  assert.ok(code.includes('recovery.cleanup(supabase,'));
});
