// Phase 1 PIN security: lockout, secure reset codes, and the lazy SHA-256 -> scrypt upgrade.
// Run: node test/pin-security.test.mjs
import assert from 'node:assert/strict';
import { createHash, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { handle } from '../netlify/lib/core.mjs';

// Pawn Force: an honest 60 second run, as in leaderboard.test.mjs.
const HONEST = { dist: 1800, orbs: 25, time: 60, score: 1800 * 2 + 250 + 300 };
const SCORE_PARTS = () => ({ dist: 1000, orbs: 10 });

function fakeStore() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async setJSON(k, v, opts = {}) {
      if (opts.onlyIfNew && m.has(k)) return { modified: false };
      m.set(k, JSON.stringify(v));
      return { modified: true };
    },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; },
    _m: m,
  };
}

let clock = 1_800_000_000_000;
const outbox = [];
const d = { players: fakeStore(), scores: fakeStore(), secret: 'test-secret', now: () => clock, sendEmail: async (m) => { outbox.push(m); } };
const lastCode = () => outbox[outbox.length - 1].text.match(/is (\d{6})/)[1];

const post = async (body) => {
  const res = await handle(new Request('https://x.test/api/leaderboard', { method: 'POST', body: JSON.stringify(body) }), d);
  return { status: res.status, data: await res.json() };
};
const board = async () => (await (await handle(new Request('https://x.test/api/leaderboard?limit=50'), d)).json()).entries;
const rec = (nk) => JSON.parse(d.players._m.get(nk));
const nameKey = (n) => n.toLowerCase().replace(/ /g, '_');
const MIN = 60_000;

// A player record exactly as the code before Phase 1 wrote it: salted SHA-256 of "salt:pin:namekey", no algo,
// no fails or lockUntil, and (optionally) a best score with its row in the scores store.
function seedLegacy(name, pin, score, at, extra = {}) {
  const nk = nameKey(name);
  const salt = crypto.randomUUID();
  const hash = createHash('sha256').update(`${salt}:${pin}:${nk}`).digest('hex');
  let best = null, rankKey = null;
  if (score) {
    rankKey = `r/${String(10_000_000 - score).padStart(8, '0')}~${String(at).padStart(13, '0')}~${nk}`;
    best = { score, ...SCORE_PARTS(score), at };
    d.scores._m.set(rankKey, JSON.stringify({ name, score, ...SCORE_PARTS(score), at }));
  }
  const r = { name, salt, hash, best, rankKey, lastAt: at || 0, created: at || clock - 9e8, email: null, ...extra };
  d.players._m.set(nk, JSON.stringify(r));
  return r;
}

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('ok  ', name); };

// ---------------------------------------------------------------- lazy upgrade
await t('a legacy SHA-256 player signs in with their existing PIN and is upgraded to scrypt, score untouched', async () => {
  seedLegacy('Old Timer', '246810', 30851, clock - 40 * 864e5);
  seedLegacy('Runner Up', '135791', 20000, clock - 30 * 864e5);
  const before = rec('old_timer');
  const boardBefore = await board();
  const scoresBefore = new Map(d.scores._m);

  const r = await post({ action: 'claim', name: 'Old Timer', pin: '246810' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.created, false);
  assert.equal(r.data.best, 30851);

  const after = rec('old_timer');
  assert.equal(after.algo, 'scrypt');
  assert.match(after.salt, /^[0-9a-f]{32}$/);
  assert.match(after.hash, /^[0-9a-f]{64}$/);
  assert.notEqual(after.hash, before.hash);
  assert.equal(after.hash, scryptSync('246810', after.salt, 32).toString('hex'), 'same scrypt settings as the central service');
  for (const k of ['name', 'best', 'rankKey', 'lastAt', 'created', 'email']) assert.deepEqual(after[k], before[k], k);

  assert.deepEqual(await board(), boardBefore, 'leaderboard unchanged');
  assert.deepEqual(new Map(d.scores._m), scoresBefore, 'scores store unchanged');
  assert.equal(rec('runner_up').algo, undefined, 'other players are not touched');

  // the same PIN keeps working on the new hash, a wrong one still fails
  assert.equal((await post({ action: 'claim', name: 'old timer', pin: '246810' })).status, 200);
  assert.equal((await post({ action: 'claim', name: 'Old Timer', pin: '246811' })).status, 403);
  assert.equal(rec('old_timer').hash, after.hash, 'no second rehash');
});

await t('a legacy player is also upgraded through a score submit, and a lower run leaves the best alone', async () => {
  seedLegacy('Submitter', '112233', 50000, clock - 20 * 864e5);
  const before = rec('submitter');
  const { data: { token } } = await post({ action: 'start' });
  clock += 75_000;
  const r = await post({ action: 'submit', name: 'Submitter', pin: '112233', token, ...HONEST });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.improved, false);
  assert.equal(r.data.best, 50000);
  const after = rec('submitter');
  assert.equal(after.algo, 'scrypt');
  assert.deepEqual(after.best, before.best);
  assert.equal(after.rankKey, before.rankKey);
});

await t('a wrong PIN on a legacy record does not upgrade it', async () => {
  seedLegacy('Untouched', '998877', 0, 0);
  const before = rec('untouched');
  assert.equal((await post({ action: 'claim', name: 'Untouched', pin: '998870' })).status, 403);
  const after = rec('untouched');
  assert.equal(after.algo, undefined);
  assert.equal(after.hash, before.hash);
  assert.equal(after.fails, 1);
});

// ---------------------------------------------------------------- new players
await t('a new player gets a scrypt hash with a random salt', async () => {
  assert.equal((await post({ action: 'claim', name: 'Fresh One', pin: '424242' })).status, 200);
  assert.equal((await post({ action: 'claim', name: 'Fresh Two', pin: '424242' })).status, 200);
  const a = rec('fresh_one'), b = rec('fresh_two');
  for (const x of [a, b]) {
    assert.equal(x.algo, 'scrypt');
    assert.match(x.salt, /^[0-9a-f]{32}$/);
    assert.equal(x.hash, scryptSync('424242', x.salt, 32).toString('hex'));
    assert.equal(x.fails, 0); assert.equal(x.lockUntil, 0);
    assert.ok(!JSON.stringify(x).includes('424242'), 'PIN not stored');
  }
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.hash, b.hash);
});

// ---------------------------------------------------------------- lockout
await t('five wrong PINs lock the name for 15 minutes and the right PIN is refused during the lock', async () => {
  await post({ action: 'claim', name: 'Locky', pin: '777777' });
  for (let i = 1; i <= 4; i++) {
    assert.equal((await post({ action: 'claim', name: 'Locky', pin: '000001' })).status, 403);
    assert.equal(rec('locky').fails, i);
  }
  const fifth = await post({ action: 'claim', name: 'Locky', pin: '000001' });
  assert.equal(fifth.status, 403);
  const lockedAt = clock;
  assert.equal(rec('locky').lockUntil, lockedAt + 15 * MIN);

  const right = await post({ action: 'claim', name: 'Locky', pin: '777777' });
  assert.equal(right.status, 429);
  assert.equal(right.data.message, 'Too many tries. Wait 15 minutes and try again.');
  // more wrong guesses during the lock are refused without extending it
  assert.equal((await post({ action: 'claim', name: 'Locky', pin: '000002' })).status, 429);
  assert.equal(rec('locky').lockUntil, lockedAt + 15 * MIN);

  clock = lockedAt + 15 * MIN - 1000;
  assert.equal((await post({ action: 'claim', name: 'Locky', pin: '777777' })).status, 429, 'still locked at 14:59');
  clock = lockedAt + 15 * MIN;
  const ok = await post({ action: 'claim', name: 'Locky', pin: '777777' });
  assert.equal(ok.status, 200, 'unlocked at 15:00');
  assert.equal(rec('locky').fails, 0); assert.equal(rec('locky').lockUntil, 0);
});

await t('the fail count resets on a successful sign-in', async () => {
  await post({ action: 'claim', name: 'Resetter', pin: '313131' });
  for (let i = 0; i < 4; i++) await post({ action: 'claim', name: 'Resetter', pin: '000000' });
  assert.equal(rec('resetter').fails, 4);
  assert.equal((await post({ action: 'claim', name: 'Resetter', pin: '313131' })).status, 200);
  assert.equal(rec('resetter').fails, 0);
  for (let i = 0; i < 4; i++) assert.equal((await post({ action: 'claim', name: 'Resetter', pin: '000000' })).status, 403);
  assert.equal((await post({ action: 'claim', name: 'Resetter', pin: '313131' })).status, 200, 'four more misses do not lock');
});

await t('submit counts towards the same lock, and a lock from submit also blocks claim', async () => {
  await post({ action: 'claim', name: 'Subby', pin: '565656' });
  const bad = { action: 'submit', name: 'Subby', pin: '000000', token: 'x', ...HONEST };
  for (let i = 0; i < 5; i++) assert.equal((await post(bad)).status, 403);
  assert.ok(rec('subby').lockUntil > clock);
  assert.equal((await post({ ...bad, pin: '565656' })).status, 429);
  assert.equal((await post({ action: 'claim', name: 'Subby', pin: '565656' })).status, 429);
  clock += 15 * MIN;
});

await t('trophy sync (progress) counts towards the same lock', async () => {
  await post({ action: 'claim', name: 'Trophy Lock', pin: '343434' });
  for (let i = 0; i < 5; i++) assert.equal((await post({ action: 'progress', name: 'Trophy Lock', pin: '000000', progress: {} })).status, 403);
  assert.equal((await post({ action: 'progress', name: 'Trophy Lock', pin: '343434', progress: {} })).status, 429);
  assert.equal((await post({ action: 'claim', name: 'Trophy Lock', pin: '343434' })).status, 429);
  clock += 15 * MIN;
  assert.equal((await post({ action: 'progress', name: 'Trophy Lock', pin: '343434', progress: {} })).status, 200);
});

await t('trophy sync upgrades a legacy hash too', async () => {
  seedLegacy('Old Trophy', '565758', 0, 0);
  assert.equal((await post({ action: 'progress', name: 'Old Trophy', pin: '565758', progress: {} })).status, 200);
  assert.equal(rec('old_trophy').algo, 'scrypt');
});

await t('one neutral message for an unknown name and a wrong PIN on submit', async () => {
  const unknown = await post({ action: 'submit', name: 'Nobody Here', pin: '123123', token: 'x', ...HONEST });
  const wrong = await post({ action: 'submit', name: 'Resetter', pin: '123123', token: 'x', ...HONEST });
  assert.equal(unknown.status, wrong.status);
  assert.equal(unknown.data.message, wrong.data.message);
  assert.equal(unknown.data.message, 'Wrong name or PIN.');
});

await t('a PIN reset by email code clears a lock and stores a scrypt hash', async () => {
  seedLegacy('Mailer', '808080', 0, 0, { email: 'mailer@example.com' });
  for (let i = 0; i < 5; i++) await post({ action: 'claim', name: 'Mailer', pin: '000000' });
  assert.ok(rec('mailer').lockUntil > clock);
  assert.equal((await post({ action: 'forgot', name: 'Mailer' })).status, 200);
  const code = lastCode();
  assert.match(code, /^\d{6}$/);
  assert.equal((await post({ action: 'reset', name: 'Mailer', code, pin: '909090' })).status, 200);
  const r = rec('mailer');
  assert.equal(r.algo, 'scrypt'); assert.equal(r.lockUntil, 0); assert.equal(r.fails, 0);
  assert.equal((await post({ action: 'claim', name: 'Mailer', pin: '909090' })).status, 200);
});

await t('reset codes come from crypto.randomInt, not Math.random', async () => {
  const src = readFileSync(new URL('../netlify/lib/core.mjs', import.meta.url), 'utf8');
  assert.ok(!src.includes('Math.random'));
  assert.match(src, /randomInt\(100000, 1000000\)/);
});

// ---------------------------------------------------------------- cost
await t('the slower hash stays far inside the function time limit', async () => {
  // Worst case per request: one legacy SHA-256 check plus one scrypt to upgrade, or one scrypt check.
  seedLegacy('Timer', '606060', 0, 0);
  const t0 = performance.now();
  assert.equal((await post({ action: 'claim', name: 'Timer', pin: '606060' })).status, 200);
  const upgradeMs = performance.now() - t0;
  const times = [];
  for (let i = 0; i < 10; i++) {
    const s = performance.now();
    assert.equal((await post({ action: 'claim', name: 'Timer', pin: '606060' })).status, 200);
    times.push(performance.now() - s);
  }
  const max = Math.max(...times), mean = times.reduce((a, b) => a + b) / times.length;
  console.log(`      upgrade sign-in ${upgradeMs.toFixed(1)} ms; scrypt sign-in mean ${mean.toFixed(1)} ms, max ${max.toFixed(1)} ms (limit: 10,000 ms synchronous function)`);
  assert.ok(upgradeMs < 1000 && max < 1000);
});

console.log(`\n${passed} tests passed`);
