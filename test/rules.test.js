import test from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../rules.js';

const line = (secs, f = i => [i / 600, 0.5]) => Array.from({ length: Math.min(600, Math.floor(secs / R.RUN_STEP)) }, (_, i) => f(i));
const run = (secs, s, extra = {}) => ({ k: 'a', c: 5, s, d: secs, at: 1000, p: R.packPath(line(secs)), q: R.packScores(Array.from({ length: Math.min(120, secs) }, (_, i) => Math.floor(s * i / secs))), ...extra });

test('ghost: a recorded path plays back where it was', () => {
  const path = line(30, i => [0.5 + 0.4 * Math.sin(i / 9), 0.5 + 0.4 * Math.cos(i / 7)]);
  const g = R.openRun(run(30, 60, { p: R.packPath(path) }));
  for (let i = 0; i < path.length; i++) {
    const at = R.runAt(g, i * R.RUN_STEP + 1e-6);
    assert.ok(Math.abs(at.x - path[i][0]) < 0.001 && Math.abs(at.y - path[i][1]) < 0.001);
  }
  const mid = R.runAt(g, 1.1), a = path[5], b = path[6];
  assert.ok(Math.abs(mid.x - (a[0] + b[0]) / 2) < 0.001, 'glides between points');
});
test('ghost: score rises, then ends on the real score and time', () => {
  const g = R.openRun(run(30, 60));
  assert.ok(R.runAt(g, 10).s < R.runAt(g, 20).s);
  assert.deepEqual([R.runAt(g, 99).s, R.runAt(g, 99).t, R.runAt(g, 99).over], [60, 30, true]);
});
test('ghost: missing, damaged and expired runs are skipped', () => {
  for (const bad of [null, {}, run(30, 60, { p: '' }), run(30, 60, { p: 'abc' }), run(30, 60, { p: '<b>!' }), run(30, 60, { q: undefined }), run(30, 60, { d: 0 })]) assert.equal(R.openRun(bad), null);
  const now = 20 * 864e5;
  assert.deepEqual(R.pickGhosts(null, 'x', 0, now), []);
  assert.deepEqual(R.pickGhosts([{}, run(30, 60, { at: 0 })], 'x', 0, now), []);
});
test('ghost: picks someone slightly better, and yourself only as a last resort', () => {
  const list = [run(30, 40, { k: 'low' }), run(30, 90, { k: 'near' }), run(30, 300, { k: 'far' }), run(30, 85, { k: 'me' })];
  const got = R.pickGhosts(list, 'me', 80, 2000, () => 0);
  assert.equal(got[0].k, 'near'); assert.equal(got.length, 2); assert.ok(got.every(g => g.k !== 'me'));
  assert.equal(R.pickGhosts([list[3]], 'me', 80, 2000)[0].k, 'me');
});
test('ghost: the server check refuses runs that do not fit the round', () => {
  const g = run(30, 60);
  assert.equal(R.checkRun(g.p, g.q, 30, 60), true);
  assert.equal(R.checkRun(g.p, g.q, 90, 60), false, 'too short for the time');
  assert.equal(R.checkRun(g.p, g.q, 14, 60), false, 'too long for the time');
  assert.equal(R.checkRun(g.p, g.q, 30, 20), false, 'scores above the final score');
  assert.equal(R.checkRun(g.p, g.q, 5, 60), false);
  assert.equal(R.checkRun(undefined, 7, 30, 60), false);
});

test('power-ups: start, run down, end, and restart without adding up', () => {
  let h = R.takePower(R.freshPowers(), 'slow');
  assert.equal(h.slow, 5);
  h = R.tickPowers(h, 3); assert.equal(h.slow, 2);
  h = R.takePower(h, 'slow'); assert.equal(h.slow, 5);
  h = R.tickPowers(h, 9); assert.equal(h.slow, 0);
  h = R.takePower(R.takePower(h, 'magnet'), 'double'); assert.deepEqual([h.magnet, h.double], [7, 7]);
});
test('power-ups: double score doubles only while it lasts', () => {
  let h = R.takePower(R.freshPowers(), 'double');
  assert.equal(R.points(3, h), 6);
  h = R.tickPowers(h, 7); assert.equal(R.points(3, h), 3);
});
test('power-ups: shield, then extra life, then out', () => {
  let h = R.takePower(R.freshPowers(), 'life'), hit = R.takeHit(true, h);
  assert.equal(hit.used, 'shield'); assert.equal(hit.held.life, true);
  hit = R.takeHit(hit.shield, hit.held); assert.equal(hit.used, 'life'); assert.equal(hit.held.life, false);
  assert.equal(R.takeHit(hit.shield, hit.held).used, null);
});
test('power-ups: a second extra life is never offered', () => {
  for (let i = 0; i < 100; i++) assert.notEqual(R.pickPower(i / 100, { ...R.freshPowers(), life: true }), 'life');
  assert.equal(new Set(Array.from({ length: 100 }, (_, i) => R.pickPower(i / 100, R.freshPowers()))).size, 4);
});
test('power-ups: the server refuses early, crowded and unknown pickups', () => {
  const t = 1e6;
  assert.equal(R.allowPower({ t }, 'double', t + 3000), null);
  assert.equal(R.allowPower({ t }, 'toString', t + 9000), null);
  const one = R.allowPower({ t }, 'double', t + 9000); assert.equal(one.doubles, 1);
  assert.equal(R.allowPower(one, 'double', t + 11000), null);
  assert.equal(R.allowPower(one, 'slow', t + 20000).doubles, 1);
  assert.equal(R.scoreCap(10, 1) - R.scoreCap(10, 0), 28);
});

test('daily: same day, same three; every day is complete', () => {
  assert.deepEqual(R.dailyFor('2026-12-23'), R.dailyFor('2026-12-23'));
  const seen = new Set();
  for (let i = 0; i < 400; i++) {
    const list = R.dailyFor(R.dayOf(i * 864e5));
    assert.equal(list.length, 3); assert.equal(new Set(list.map(c => c.kind)).size, 3);
    list.forEach(c => { assert.ok(R.dailyText(c)); seen.add(c.kind + c.n); });
  }
  assert.ok(seen.size > 14, 'challenges rotate');
});
test('daily: the day turns over at midnight UTC', () => {
  const last = Date.UTC(2026, 11, 23, 23, 59, 59, 999);
  assert.equal(R.dayOf(last), '2026-12-23'); assert.equal(R.dayOf(last + 1), '2026-12-24');
  assert.equal(R.untilReset(last), 1); assert.equal(R.untilReset(last + 1), 864e5);
});
test('daily: reported stats are trimmed to what the time allows', () => {
  const st = R.trimStats({ dots: 9999, close: 1e9, blast: 500, clean: 999, pure: 999 }, 20, 50, { t: 0, first: 9000 });
  assert.deepEqual(st, { time: 20, score: 50, dots: 39, close: 18, blast: 4, clean: 20, pure: 9 });
  assert.equal(R.trimStats(undefined, 20, 5, { t: 0 }).dots, 0);
  assert.equal(R.trimStats({ dots: 'many', close: -4, blast: NaN }, 20, 5, { t: 0 }).close, 0);
});
