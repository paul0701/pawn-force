// The server-to-server migration actions the central accounts service calls.
// Run: node test/migration-endpoint.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { handle } from '../netlify/lib/core.mjs';

function fakeStore() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async setJSON(k, v, opts = {}) { if (opts.onlyIfNew && m.has(k)) return { modified: false }; m.set(k, JSON.stringify(v)); return { modified: true }; },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; },
    _m: m,
  };
}
let clock = 1_800_000_000_000;
const SECRET = 'mig-secret';
const d = { players: fakeStore(), scores: fakeStore(), secret: 'test-secret', now: () => clock, migrateSecret: SECRET };
const post = async (body, key, dd = d) => {
  const headers = key === undefined ? {} : { 'x-migrate-key': key };
  const res = await handle(new Request('https://x.test/api/leaderboard', { method: 'POST', headers, body: JSON.stringify(body) }), dd);
  return { status: res.status, data: await res.json() };
};
const rec = (nk) => JSON.parse(d.players._m.get(nk));

// a record exactly as the pre-Phase-1 code wrote it, with a ranked score
const salt = crypto.randomUUID();
const at = clock - 50 * 864e5;
const rankKey = `r/${String(10_000_000 - 30851).padStart(8, '0')}~${String(at).padStart(13, '0')}~old_player`;
d.players._m.set('old_player', JSON.stringify({ name: 'Old Player', salt, hash: createHash('sha256').update(`${salt}:246810:old_player`).digest('hex'), best: { score: 30851, at }, rankKey, lastAt: at, created: at - 1e6, email: 'old@example.com' }));
d.scores._m.set(rankKey, JSON.stringify({ name: 'Old Player', score: 30851, at }));

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('ok  ', name); };

await t('the actions do not exist without MIGRATE_SECRET on the site, or without the right key', async () => {
  const off = { ...d, migrateSecret: undefined };
  assert.equal((await post({ action: 'legacy-verify', name: 'Old Player', pin: '246810' }, SECRET, off)).status, 400);
  assert.equal((await post({ action: 'legacy-verify', name: 'Old Player', pin: '246810' }, '', off)).status, 400);
  assert.equal((await post({ action: 'legacy-verify', name: 'Old Player', pin: '246810' })).status, 400);
  assert.equal((await post({ action: 'legacy-verify', name: 'Old Player', pin: '246810' }, 'wrong')).status, 400);
  assert.equal((await post({ action: 'legacy-mark', name: 'Old Player', to: 'old player' }, 'wrong')).status, 400);
  assert.equal(rec('old_player').migratedAt, undefined);
  assert.equal(rec('old_player').fails, undefined, 'a refused call does not even count as a guess');
});

await t('verify: unknown name, wrong PIN (counted), right PIN (upgraded, best and email returned)', async () => {
  assert.deepEqual((await post({ action: 'legacy-verify', name: 'Nobody', pin: '111111' }, SECRET)).data, { exists: false });
  const wrong = await post({ action: 'legacy-verify', name: 'Old Player', pin: '111111' }, SECRET);
  assert.equal(wrong.data.exists, true); assert.equal(wrong.data.ok, false); assert.equal(wrong.data.locked, false);
  assert.equal(rec('old_player').fails, 1);
  const right = await post({ action: 'legacy-verify', name: 'old player', pin: '246810' }, SECRET);
  assert.equal(right.status, 200);
  assert.equal(right.data.ok, true); assert.equal(right.data.name, 'Old Player'); assert.equal(right.data.email, 'old@example.com');
  assert.deepEqual(right.data.best, { score: 30851, at });
  assert.equal(right.data.migratedAt, null);
  assert.ok(!('hash' in right.data) && !('salt' in right.data), 'no hash leaves the site');
  assert.equal(rec('old_player').algo, 'scrypt'); assert.equal(rec('old_player').fails, 0);
});

await t('verify goes through the same lockout', async () => {
  for (let i = 0; i < 5; i++) await post({ action: 'legacy-verify', name: 'Old Player', pin: '000000' }, SECRET);
  const r = await post({ action: 'legacy-verify', name: 'Old Player', pin: '246810' }, SECRET);
  assert.equal(r.data.ok, false); assert.equal(r.data.locked, true);
  clock += 15 * 60_000;
  assert.equal((await post({ action: 'legacy-verify', name: 'Old Player', pin: '246810' }, SECRET)).data.ok, true);
});

await t('mark sets migratedAt once, never deletes, and the old path keeps working', async () => {
  const scoresBefore = new Map(d.scores._m);
  const m1 = await post({ action: 'legacy-mark', name: 'Old Player', to: 'old player', how: 'created' }, SECRET);
  assert.equal(m1.status, 200); assert.equal(m1.data.migratedAt, clock);
  clock += 1000;
  const m2 = await post({ action: 'legacy-mark', name: 'Old Player', to: 'someone else' }, SECRET);
  assert.equal(m2.data.migratedAt, clock - 1000, 'the first mark stands');
  assert.equal(rec('old_player').migratedTo, 'old player'); assert.equal(rec('old_player').migratedHow, 'created');
  assert.deepEqual(new Map(d.scores._m), scoresBefore, 'scores untouched');
  assert.equal(rec('old_player').best.score, 30851);
  assert.equal((await post({ action: 'claim', name: 'Old Player', pin: '246810' })).status, 200, 'old sign-in still works');
  const lb = await (await handle(new Request('https://x.test/api/leaderboard'), d)).json();
  assert.equal(lb.entries[0].name, 'Old Player'); assert.equal(lb.entries[0].score, 30851);
  assert.equal((await post({ action: 'legacy-mark', name: 'Nobody', to: 'x' }, SECRET)).status, 404);
});

console.log(`\n${passed} tests passed`);
