import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeRedis } from './redis.js';
import { dailyFor, dayOf, packPath, packScores } from '../rules.js';

process.env.KV_REST_API_URL = 'http://redis.test'; process.env.KV_REST_API_TOKEN = 'secret';
const { GET, POST } = await import('../api/hold.js');
const realNow = Date.now;
let db, ip = 0;
function fresh(ms) {
  db = fakeRedis(); if (ms) db.clock.ms = ms;
  Date.now = () => db.clock.ms; ip++;
  globalThis.fetch = async (_, o) => new Response(JSON.stringify(db.answer(JSON.parse(o.body))));
}
test.after(() => { Date.now = realNow; });
const wait = s => { db.clock.ms += s * 1000; };
const id = n => `${String(n).padStart(8, '0')}-0000-0000-0000-000000000000`;
const send = async (o, addr = '10.0.0.' + ip) => { const r = await POST(new Request('http://x/api/hold', { method: 'POST', headers: { 'x-forwarded-for': addr }, body: JSON.stringify(o) })); return { status: r.status, ...(await r.json()) }; };
const read = async (q = '') => (await GET(new Request('http://x/api/hold' + q))).json();
const p = (n, o) => ({ id: id(n), pid: id(100 + n), c: n, x: 0.5, y: 0.5, s: 0, ...o });
const path = secs => ({ path: packPath(Array.from({ length: Math.min(600, secs * 5) }, () => [0.4, 0.6])), marks: packScores(Array.from({ length: Math.min(120, secs) }, (_, i) => i)) });

test('multiplayer: join, see each other, attack, knock out, leave', async () => {
  fresh();
  await send(p(1, { act: 'start' })); const two = await send(p(2, { act: 'start' }));
  assert.equal(two.live.length, 1); wait(2);
  const seen = await send(p(1, { act: 'beat', s: 3 })); assert.equal(seen.live[0].c, 2);
  await send(p(1, { act: 'beat', s: 3, hit: { to: seen.live[0].k, k: 1 } }));
  const hurt = await send(p(2, { act: 'beat', s: 2 })); assert.equal(hurt.hits[0].k, 1); assert.equal(hurt.hits[0].c, 1);
  await send(p(2, { act: 'stop', s: 2, by: hurt.hits[0].from }));
  const after = await send(p(1, { act: 'beat', s: 5 })); assert.equal(after.live.length, 0); assert.equal(after.hits[0].ko, 1);
  const end = await send(p(1, { act: 'stop', s: 6 })); assert.equal(end.rank, 1); assert.equal(end.top[0].s, 6);
  assert.equal((await read()).live.length, 0);
});
test('multiplayer: a silent player disappears after five seconds', async () => {
  fresh(); await send(p(1, { act: 'start' })); assert.equal((await read()).live.length, 1); wait(6); assert.equal((await read()).live.length, 0);
  assert.equal((await send(p(1, { act: 'beat', s: 5 }))).status, 200, 'and may come back');
});
test('arena: nobody appears without starting a round', async () => {
  fresh();
  assert.equal((await send(p(9, { act: 'beat', s: 5 }))).status, 410);
  assert.equal((await send(p(9, { act: 'stop', s: 5 }))).status, 400);
  assert.equal((await read()).live.length, 0);
  await send(p(1, { act: 'start' })); wait(2); await send(p(1, { act: 'stop', s: 2 }));
  assert.equal((await send(p(1, { act: 'beat', s: 5 }))).status, 410, 'nor after it ended');
});
// Runs `act` once, right after the server's nth database call for a request has answered.
function between(act, nth = 1) {
  const plain = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (u, o) => {
    const res = await plain(u, o);
    if (++calls === nth) { globalThis.fetch = plain; await act(); }
    return res;
  };
}
const boardRows = () => Object.values(db.seen('day:' + dayOf(db.clock.ms)) || {}).length;

test('race: a stop that lands inside a beat keeps the player out of the arena', async () => {
  fresh(); await send(p(1, { act: 'start' })); await send(p(2, { act: 'start' })); wait(3);
  let stopped; between(async () => { stopped = await send(p(1, { act: 'stop', s: 8 })); });
  const late = await send(p(1, { act: 'beat', s: 9 }));
  assert.equal(stopped.status, 200); assert.equal(late.status, 410);
  assert.deepEqual((await read()).live.map(q => q.c), [2]);
  assert.equal((await send(p(1, { act: 'beat', s: 9 }))).status, 410, 'later beats fail too');
  assert.deepEqual((await send(p(2, { act: 'beat', s: 5 }))).live, []);
});
test('race: wherever a stop lands in a power-up beat, the round stays over and is paid once', async () => {
  for (const nth of [1, 2, 3]) {
    fresh(); await send(p(1, { act: 'start' })); wait(200);
    let stopped = null; const stop = async () => { stopped = await send(p(1, { act: 'stop', s: 100, st: everything })); };
    between(stop, nth); const late = await send(p(1, { act: 'beat', s: 100, up: 'double' })); if (!stopped) await stop();
    assert.equal(late.status, nth === 1 ? 410 : 200);
    assert.equal(stopped.status, 200); assert.equal(stopped.mine.stars, 3);
    assert.equal((await read()).live.length, 0, 'call ' + nth);
    assert.equal((await send(p(1, { act: 'beat', s: 100 }))).status, 410);
    assert.equal((await send(p(1, { act: 'stop', s: 999, st: everything }))).status, 400);
    assert.equal(Object.values(db.seen('stars'))[0], '3'); assert.equal(db.seen('recent').length, 1);
  }
});
test('race: an attack in the late beat is not delivered', async () => {
  fresh(); await send(p(1, { act: 'start' })); await send(p(2, { act: 'start' })); wait(2);
  const to = (await send(p(1, { act: 'beat' }))).live[0].k;
  between(() => send(p(1, { act: 'stop', s: 1 })));
  await send(p(1, { act: 'beat', s: 1, hit: { to, k: 1 } }));
  assert.deepEqual((await send(p(2, { act: 'beat' }))).hits, []);
});
test('race: two stops at once count one round', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(10);
  const both = await Promise.all([send(p(1, { act: 'stop', s: 8 })), send(p(1, { act: 'stop', s: 8 }))]);
  assert.deepEqual(both.map(q => q.status).sort(), [200, 400]); assert.equal(db.seen('recent').length, 1);
});
test('race: a stop that lands inside a start leaves nobody behind', async () => {
  fresh(); between(() => send(p(1, { act: 'stop' }))); await send(p(1, { act: 'start' }));
  assert.equal((await read()).live.length, 0);
});
test('race: a stop that overtakes its own start wins', async () => {
  fresh(); assert.equal((await send(p(1, { act: 'stop' }))).status, 400);
  assert.equal((await send(p(1, { act: 'start' }))).status, 400); assert.equal((await read()).live.length, 0);
});
test('race: two beats at once keep both the pickup and the player', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(10);
  between(() => send(p(1, { act: 'beat', s: 5, up: 'double' })));
  assert.equal((await send(p(1, { act: 'beat', s: 6 }))).status, 200);
  assert.equal((await send(p(1, { act: 'stop', s: 9999 }))).top[0].s, 83);
});
test('rounds: a stopped id cannot be started again', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(5); await send(p(1, { act: 'stop', s: 4 }));
  for (const gap of [0, 60, 3600]) { wait(gap); assert.equal((await send(p(1, { act: 'start' }))).status, 400); }
  assert.equal((await read()).live.length, 0);
});
test('rounds: an expired round cannot beat, score or restart', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(1801);
  assert.equal((await send(p(1, { act: 'beat', s: 5 }))).status, 410);
  assert.equal((await send(p(1, { act: 'start' }))).status, 400);
  assert.equal((await send(p(1, { act: 'stop', s: 5 }))).status, 400);
  assert.equal((await read()).live.length, 0); assert.equal(boardRows(), 0);
});
test('rounds: a player kept alive only by beats still expires', async () => {
  fresh(); await send(p(1, { act: 'start' })); let last;
  for (let i = 0; i < 460; i++) { wait(4); last = await send(p(1, { act: 'beat', s: 1 })); if (last.status !== 200) break; }
  assert.equal(last.status, 410); assert.equal((await read()).live.length, 0);
});

test('ghosts: a run is saved, listed, and never counts as live', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(30);
  await send(p(1, { act: 'stop', s: 60, ...path(30) }));
  const { runs } = await read('?ghosts'); assert.equal(runs.length, 1); assert.deepEqual([runs[0].s, runs[0].d, runs[0].c], [60, 30, 1]);
  assert.equal((await read()).live.length, 0);
  await send(p(2, { act: 'start' })); wait(2);
  const r = await send(p(2, { act: 'beat', s: 1, hit: { to: runs[0].k, k: 0 } }));
  assert.equal(r.live.length, 0); assert.equal(db.seen('hits:' + runs[0].k), undefined, 'cannot be attacked');
});
test('ghosts: bad paths are dropped, the score still counts, and storage stays small', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(30);
  const r = await send(p(1, { act: 'stop', s: 20, path: '<script>', marks: 'x' })); assert.equal(r.rank, 1);
  assert.deepEqual((await read('?ghosts')).runs, []);
  for (let n = 1; n <= 20; n++) { ip++; await send(p(n + 10, { act: 'start' })); wait(15); await send(p(n + 10, { act: 'stop', s: 20, ...path(15) })); }
  const { runs } = await read('?ghosts'); assert.equal(runs.length, 16); assert.ok(!runs.some(q => q.c === 11), 'oldest left first');
  db.data.get('ghosts').bad = '{oops'; assert.equal((await read('?ghosts')).runs.length, 16);
});
test('score: capped by time, raised only by accepted Double Score', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(10);
  assert.equal((await send(p(1, { act: 'stop', s: 9999 }))).top[0].s, 55);
  fresh(); await send(p(1, { act: 'start' })); wait(10); await send(p(1, { act: 'beat', s: 5, up: 'double' }));
  await send(p(1, { act: 'beat', s: 5, up: 'double' })); await send(p(1, { act: 'beat', s: 5, up: 'double' }));
  assert.equal((await send(p(1, { act: 'stop', s: 9999 }))).top[0].s, 83, 'three claims at once count as one');
  fresh(); await send(p(1, { act: 'start' })); wait(2); await send(p(1, { act: 'beat', s: 1, up: 'double' })); wait(8);
  assert.equal((await send(p(1, { act: 'stop', s: 9999 }))).top[0].s, 55, 'too early to be real');
});
test('score: a live score cannot be invented either', async () => {
  fresh(); await send(p(1, { act: 'start' })); await send(p(2, { act: 'start' })); wait(2);
  await send(p(1, { act: 'beat', s: 90000 })); assert.ok((await send(p(2, { act: 'beat' }))).live[0].s < 60);
});

const everything = { dots: 400, close: 400, blast: 400, clean: 400, pure: 400 };
test('daily: finishing pays one star each, once', async () => {
  fresh(); const list = dailyFor(dayOf(db.clock.ms));
  await send(p(1, { act: 'start' })); wait(200);
  const one = await send(p(1, { act: 'stop', s: 600, st: everything }));
  assert.deepEqual(one.mine.done, [true, true, true]); assert.equal(one.mine.stars, 3); assert.equal(one.mine.fresh.length, 3);
  assert.deepEqual(one.mine.best, list.map(c => c.n));
  await send(p(3, { act: 'start', pid: id(101) })); wait(200);
  const two = await send(p(3, { act: 'stop', pid: id(101), s: 600, st: everything })); assert.equal(two.mine.stars, 3); assert.deepEqual(two.mine.fresh, []);
  assert.equal((await send(p(1, { act: 'stop', s: 600, st: everything }))).status, 400, 'the same round cannot end twice');
});
test('daily: two rounds ending together are paid once', async () => {
  fresh(); await send(p(1, { act: 'start' })); await send(p(3, { act: 'start', pid: id(101) })); wait(200);
  const both = await Promise.all([send(p(1, { act: 'stop', s: 600, st: everything })), send(p(3, { act: 'stop', pid: id(101), s: 600, st: everything }))]);
  assert.equal(both[0].mine.fresh.length + both[1].mine.fresh.length, 3); assert.equal(db.seen('stars')[Object.keys(db.seen('stars'))[0]], '3');
});
test('daily: progress is kept, survives a reload, and starts over the next day', async () => {
  fresh(Date.UTC(2026, 11, 23, 23, 50)); await send(p(1, { act: 'start' })); wait(20); await send(p(1, { act: 'stop', s: 20, st: {} }));
  const now = (await send({ act: 'me', pid: id(101) })).daily, list = dailyFor('2026-12-23');
  list.forEach((c, i) => { if (c.kind === 'time') assert.equal(now.best[i], 20); }); assert.equal(now.day, '2026-12-23');
  wait(1200); const next = (await send({ act: 'me', pid: id(101) })).daily;
  assert.equal(next.day, '2026-12-24'); assert.deepEqual(next.best, [0, 0, 0]);
});
test('daily: claims without the time to back them are worth nothing', async () => {
  fresh(); await send(p(1, { act: 'start' })); wait(2);
  const r = await send(p(1, { act: 'stop', s: 9999, st: everything })); assert.equal(r.mine.stars, 0); assert.deepEqual(r.mine.done, [false, false, false]);
});
test('limits: rounds and progress reads per minute, and message size', async () => {
  fresh(); let last; for (let i = 0; i < 61; i++) last = await send(p(200 + i, { act: 'start' })); assert.equal(last.status, 429);
  for (let i = 0; i < 61; i++) last = await send({ act: 'me', pid: id(1) }); assert.equal(last.status, 429);
  assert.equal((await send(p(1, { act: 'stop', path: 'a'.repeat(9000) }))).status, 413);
  for (const bad of [null, 5, [], { act: 'me', pid: 'x' }, p(1, { act: 'start', x: 7 }), p(1, { act: 'start', c: 5000 })]) assert.equal((await send(bad)).status, 400);
});
test('rounds started before the update can still finish', async () => {
  fresh(); await send(p(1, { act: 'start' })); const k = [...db.data.keys()].find(q => q.startsWith('round:')); db.data.set(k, String(db.clock.ms)); wait(10);
  assert.equal((await send(p(1, { act: 'stop', s: 12 }))).top[0].s, 12);
});
test('visits and stats still work', async () => {
  fresh(); await send({ act: 'visit', pid: id(1), ref: 'www.reddit.com' }); const s = await read('?stats'); assert.equal(s.visitors, 1); assert.equal(s.sources.reddit, 1);
});
test('other sites, such as the itch.io copy, may read every answer, errors included', async () => {
  fresh();
  const ask = body => POST(new Request('http://x/api/hold', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-forwarded-for': '1' }, body }));
  const all = [await GET(new Request('http://x/api/hold')), await GET(new Request('http://x/api/hold?ghosts')), await ask(JSON.stringify(p(1, { act: 'start' }))), await ask('nonsense'), await ask(JSON.stringify(p(9, { act: 'beat' })))];
  assert.deepEqual(all.map(r => r.status), [200, 200, 200, 400, 410]);
  assert.ok(all.every(r => r.headers.get('access-control-allow-origin') === '*'));
});
