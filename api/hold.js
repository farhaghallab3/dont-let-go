// Live arena for Don't let go. Uses the Upstash Redis REST API, no packages needed.
// GET  /api/hold                                  -> who is playing, last runs, today's top, total
// POST /api/hold { act, id, pid, c, x, y, s, ... } -> act: "start" | "beat" | "stop"
// POST /api/hold { act: "visit", pid, ref }       -> counts a visit
// GET  /api/hold?stats                            -> totals for stats.html
// GET  /api/hold?ghosts                           -> recorded runs to race when nobody is live
// POST /api/hold { act: "me", pid }               -> today's challenge progress and stars
// Names travel as a number (c) that the page turns into words, so nobody can send their own text.
import { createHash } from 'node:crypto';
import { dayOf, scoreCap, allowPower, checkRun, dailyFor, dailyProgress, trimStats } from '../rules.js';

const STALE = 5_000;   // a player leaves the arena 5s after their last beat
const NAMES = 1600;    // 40 x 40 words in index.html
const LIMIT = 60;      // starts per minute from one network
const GHOSTS = 16;     // recorded runs kept, one per player
const MAX_BODY = 8000; // characters
const ROUND = 1800;    // seconds a round may last after its start or its last power-up
const USED = 86400;    // seconds a round ID stays used, so it can never start twice

const env = () => ({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});
// Public keys are hashes, so seeing a rival never lets you act as them.
const hash = v => createHash('sha256').update(v + env().token).digest('hex').slice(0, 12);

async function redis(commands) {
  const { url, token } = env();
  const res = await fetch(url + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error('redis ' + res.status);
  return (await res.json()).map(r => {
    if (r.error) throw new Error(r.error);
    return r.result;
  });
}

// The itch.io copy of the game calls this from another address. There are no cookies or logins here to protect.
const OPEN = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Date' };
const json = (body, status = 200, cache = 'no-store') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': cache, ...OPEN } });
const today = () => 'day:' + dayOf(Date.now());

function arena(flat, skip) {
  const live = [], old = [], now = Date.now();
  let own = null;
  for (let i = 0; i < (flat || []).length; i += 2) {
    const p = JSON.parse(flat[i + 1]);
    if (flat[i] === skip) own = p;
    if (now - p.at > STALE) old.push(flat[i]);
    else if (flat[i] !== skip) live.push({ k: flat[i], c: p.c, x: p.x, y: p.y, s: p.s });
  }
  return { live: live.sort((a, b) => b.s - a.s).slice(0, 12), old, own };
}
const BOARD = () => [['LRANGE', 'recent', 0, 11], ['ZRANGE', today(), 0, 4, 'REV', 'WITHSCORES'], ['GET', 'total']];
function board([recent, top, total]) {
  const list = [];
  for (let i = 0; i < top.length; i += 2) { const [k, c] = top[i].split(':'); list.push({ k, c: +c, s: +top[i + 1] }); }
  const day = dayOf(Date.now());
  return { recent: recent.map(r => JSON.parse(r)), top: list, total: +total || 0, day, daily: dailyFor(day) };
}

// Visitor numbers. People are counted with HyperLogLog, so only an estimate of the count is kept, not a list of IDs.
const cairo = ago => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(Date.now() - ago * 864e5);
const KEEP = 60 * 86400;
const SOURCES = [['reddit', /reddit|redd\.it/], ['x', /(^|\.)(x|twitter)\.com$|^t\.co$/], ['hackernews', /ycombinator/], ['facebook', /facebook|fb\./],
  ['instagram', /instagram/], ['whatsapp', /whatsapp/], ['linkedin', /linkedin|lnkd/], ['github', /github/], ['google', /google\./], ['itch', /itch\.io/]];
const BOT = /bot|crawl|spider|headless|preview|vercel|lighthouse|scan|curl|python|monitor/i;
async function visit(request, b) {
  if (BOT.test(request.headers.get('user-agent') || '')) return json({ ok: true });
  const who = hash(b.pid), day = cairo(0);
  if (await tooMany('vrate:', request)) return json({ error: 'too many' }, 429);
  const [, , fresh] = await redis([['PFADD', 'v2:' + day, who], ['EXPIRE', 'v2:' + day, KEEP], ['PFADD', 'v2:all', who]]);
  if (fresh) {
    const land = request.headers.get('x-vercel-ip-country') || '', ref = typeof b.ref === 'string' ? b.ref.slice(0, 100).toLowerCase() : '';
    const from = !ref ? 'direct' : (SOURCES.find(([, re]) => re.test(ref)) || ['other'])[0];
    await redis([['HINCRBY', 'countries2', /^[A-Z]{2}$/.test(land) ? land : '??', 1], ['HINCRBY', 'sources2', from, 1]]);
  }
  return json({ ok: true });
}
const pairs = flat => { const o = {}; for (let i = 0; i < (flat || []).length; i += 2) o[flat[i]] = +flat[i + 1]; return o; };
async function stats() {
  const days = Array.from({ length: 7 }, (_, i) => cairo(i));
  const got = await redis([['PFCOUNT', 'v2:all'], ['PFCOUNT', 'p2:all'], ['GET', 'total'], ['HGETALL', 'countries2'], ['HGETALL', 'sources2'], ['HGETALL', 'arena'],
    ...days.flatMap(d => [['PFCOUNT', 'v2:' + d], ['PFCOUNT', 'p2:' + d], ['HGETALL', 's2:' + d]])]);
  const [visitors, players, rounds, countries, sources, flat, ...rest] = got;
  return json({
    visitors, players, rounds: +rounds || 0, now: arena(flat).live.length, countries: pairs(countries), sources: pairs(sources),
    days: days.map((day, i) => { const p = pairs(rest[i * 3 + 2]); return { day, visitors: rest[i * 3], players: rest[i * 3 + 1], rounds: p.rounds || 0, secs: p.secs || 0 }; }),
  }, 200, 'public, max-age=0, s-maxage=20');
}

// Recorded runs live in their own keys and are never read as live players.
async function ghosts() {
  const [flat] = await redis([['HGETALL', 'ghosts']]);
  const runs = [];
  for (let i = 1; i < (flat || []).length; i += 2) try { runs.push(JSON.parse(flat[i])); } catch { /* skip a damaged run */ }
  return json({ runs }, 200, 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
}
async function saveGhost(who, b, s, secs, now) {
  if (!checkRun(b.path, b.marks, secs, s)) return;
  const run = JSON.stringify({ k: who, c: b.c, s, d: Math.round(secs * 10) / 10, at: now, p: b.path, q: b.marks });
  const [, , size] = await redis([['HSET', 'ghosts', who, run], ['ZADD', 'ghosts:at', now, who], ['ZCARD', 'ghosts:at'], ['EXPIRE', 'ghosts', KEEP], ['EXPIRE', 'ghosts:at', KEEP]]);
  if (size > GHOSTS) {
    const [out] = await redis([['ZPOPMIN', 'ghosts:at', size - GHOSTS]]), gone = out.filter((_, i) => i % 2 === 0);
    if (gone.length) await redis([['HDEL', 'ghosts', ...gone]]);
  }
}

// Daily challenges. The server works out progress itself and gives each star once.
const dailyKey = (day, who) => 'daily:' + day + ':' + who;
const showDaily = (day, have, stars) => ({ day, list: dailyFor(day), best: [0, 1, 2].map(i => have['p' + i] || 0), done: [0, 1, 2].map(i => !!have['d' + i]), stars: +stars || 0 });
async function me(request, b) {
  if (await tooMany('mrate:', request)) return json({ error: 'too many' }, 429);
  const who = hash(b.pid), day = dayOf(Date.now());
  const [have, stars] = await redis([['HGETALL', dailyKey(day, who)], ['HGET', 'stars', who]]);
  return json({ daily: showDaily(day, pairs(have), stars) });
}
async function settleDaily(who, day, stat) {
  const key = dailyKey(day, who), list = dailyFor(day), [flat] = await redis([['HGETALL', key]]), have = pairs(flat);
  const got = list.map(c => dailyProgress(c, stat)), write = [], claims = [];
  got.forEach((v, i) => {
    if (v > (have['p' + i] || 0)) { write.push('p' + i, v); have['p' + i] = v; }
    if (v >= list[i].n && !have['d' + i]) claims.push(i);
  });
  if (write.length || claims.length) {
    // HSETNX answers 1 to one caller only, so two rounds ending together cannot both be paid.
    const won = await redis([...claims.map(i => ['HSETNX', key, 'd' + i, 1]), ...(write.length ? [['HSET', key, ...write]] : []), ['EXPIRE', key, 3 * 86400]]);
    claims.forEach(i => { have['d' + i] = 1; });
    const fresh = claims.filter((_, j) => won[j] === 1);
    if (fresh.length) {
      const [stars] = await redis([['HINCRBY', 'stars', who, fresh.length]]);
      return { ...showDaily(day, have, stars), fresh };
    }
  }
  const [stars] = await redis([['HGET', 'stars', who]]);
  return { ...showDaily(day, have, stars), fresh: [] };
}

// The address is hashed, used only for the rate limit, and expires after a minute.
async function tooMany(name, request) {
  const key = name + hash((request.headers.get('x-forwarded-for') || '').split(',')[0].trim());
  const [, hits] = await redis([['SET', key, 0, 'EX', 60, 'NX'], ['INCR', key]]);
  return hits > LIMIT;
}
// Rounds. `round:<key>` holds the start time and the accepted power-ups while a round runs, then ENDED.
// Each script runs in Redis as one step, so nothing can happen between its check and its writes.
const ENDED = 'ended';
// Returns null unless the round is running.
function openRound(text, now) {
  if (!text || text === ENDED) return null;
  const v = JSON.parse(text), rec = typeof v === 'number' ? { t: v } : v;
  return now - (rec.last || rec.t) < ROUND * 1000 ? rec : null;
}
// KEYS round, arena, total. ARGV round record, seconds to keep it, player key, player state.
const JOIN = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2]) == false then
  return 0
end
redis.call('HSET', KEYS[2], ARGV[3], ARGV[4])
redis.call('INCR', KEYS[3])
return 1`;
// Writes only if the round record is still the one that was checked. A stop always changes it.
// KEYS round, arena, own hits, rival hits. ARGV checked record, player key, player state, new record or '', seconds to keep it, rival key or '', attack.
const BEAT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return {0, {}}
end
redis.call('HSET', KEYS[2], ARGV[2], ARGV[3])
if ARGV[4] ~= '' then
  redis.call('SET', KEYS[1], ARGV[4], 'EX', ARGV[5])
end
if ARGV[6] ~= '' and redis.call('HEXISTS', KEYS[2], ARGV[6]) == 1 then
  redis.call('RPUSH', KEYS[4], ARGV[7])
  redis.call('EXPIRE', KEYS[4], 6)
end
local hits = redis.call('LRANGE', KEYS[3], 0, 4)
redis.call('LTRIM', KEYS[3], 5, -1)
return {1, hits}`;
// Hands the round record to one caller only. A stop that arrives before its start also closes the ID, for a minute.
// KEYS round, arena. ARGV ended mark, seconds to keep it, player key.
const STOP = `
local record = redis.call('GET', KEYS[1])
if record == ARGV[1] then
  return false
end
redis.call('HDEL', KEYS[2], ARGV[3])
if record == false then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', 60)
  return false
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return record`;
const lua = (script, keys, args) => ['EVAL', script, keys.length, ...keys, ...args];

async function guard(run) {
  if (!env().url || !env().token) return json({ error: 'database not connected' }, 503);
  try { return await run(); } catch (e) { console.error(e); return json({ error: 'unavailable' }, 502); }
}

export const GET = request => guard(async () => {
  if (new URL(request.url, 'http://x').searchParams.has('stats')) return stats();
  if (new URL(request.url, 'http://x').searchParams.has('ghosts')) return ghosts();
  const [flat, ...rest] = await redis([['HGETALL', 'arena'], ...BOARD()]);
  return json({ live: arena(flat).live, ...board(rest) }, 200, 'public, max-age=0, s-maxage=2');
});

export const POST = request => guard(async () => {
  let b;
  try { const text = await request.text(); if (text.length > MAX_BODY) return json({ error: 'too large' }, 413); b = JSON.parse(text); } catch { return json({ error: 'bad request' }, 400); }
  const uuid = /^[0-9a-f-]{36}$/, unit = v => Number.isFinite(v) && v >= 0 && v <= 1;
  if (b && b.act === 'visit' && uuid.test(b.pid)) return visit(request, b);
  if (b && b.act === 'me' && uuid.test(b.pid)) return me(request, b);
  if (!b || !uuid.test(b.id) || !uuid.test(b.pid) || !Number.isInteger(b.c) || b.c < 0 || b.c >= NAMES
    || !unit(b.x) || !unit(b.y) || !Number.isInteger(b.s) || b.s < 0) return json({ error: 'bad request' }, 400);
  const now = Date.now(), key = hash(b.id), who = hash(b.pid), round = 'round:' + key;
  const state = s => JSON.stringify({ c: b.c, x: b.x, y: b.y, s, at: now });

  if (b.act === 'start') {
    if (await tooMany('rate:', request)) return json({ error: 'too many' }, 429);
    const [fresh, flat] = await redis([lua(JOIN, [round, 'arena', 'total'], [JSON.stringify({ t: now }), USED, key, state(0)]), ['HGETALL', 'arena']]);
    if (!fresh) return json({ error: 'bad request' }, 400);
    const { live, old } = arena(flat, key);
    if (old.length) await redis([['HDEL', 'arena', ...old]]);
    return json({ live, who });
  }

  if (b.act === 'beat') {
    // The record can also change because another beat of the same round took a power-up. Then read it again.
    for (let i = 0; i < 3; i++) {
      const [flat, text] = await redis([['HGETALL', 'arena'], ['GET', round]]);
      const { live, own } = arena(flat, key), rec = openRound(text, now), h = b.hit;
      if (!rec) {
        if (own) await redis([['HDEL', 'arena', key]]);
        return json({ error: 'no round' }, 410);
      }
      const secs = (now - rec.t) / 1000, next = b.up && allowPower(rec, b.up, now);
      const to = h && [0, 1, 2].includes(h.k) && live.some(p => p.k === h.to) ? h.to : '';
      const [[done, hits]] = await redis([lua(BEAT, [round, 'arena', 'hits:' + key, 'hits:' + to],
        [text, key, state(Math.min(b.s, scoreCap(secs, Math.ceil(secs / 11)))), next ? JSON.stringify(next) : '', USED, to, JSON.stringify({ k: h?.k, c: b.c, from: key })])]);
      if (done) return json({ live, hits: hits.map(x => JSON.parse(x)) });
    }
    return json({ error: 'busy' }, 409);
  }

  if (b.act === 'stop') {
    const [text] = await redis([lua(STOP, [round, 'arena'], [ENDED, USED, key])]);
    let rec = openRound(text, now);
    if (!rec) return json({ error: 'bad request' }, 400);
    if (b.up) rec = allowPower(rec, b.up, now) || rec;
    // A score cannot be higher than the time really played allows.
    const secs = (now - rec.t) / 1000, s = Math.min(b.s, scoreCap(secs, rec.doubles)), day = today(), member = who + ':' + b.c;
    const out = [['ZADD', day, 'GT', s, member], ['EXPIRE', day, 172800],
      ['LPUSH', 'recent', JSON.stringify({ k: who, c: b.c, s, d: Math.round(secs) })], ['LTRIM', 'recent', 0, 11]];
    if (typeof b.by === 'string' && /^[0-9a-f]{12}$/.test(b.by) && b.by !== key)
      out.push(['RPUSH', 'hits:' + b.by, JSON.stringify({ ko: 1, c: b.c })], ['EXPIRE', 'hits:' + b.by, 6]);
    if (secs < 3) out.splice(2, 2);
    const log = cairo(0);
    out.push(['PFADD', 'p2:' + log, who], ['EXPIRE', 'p2:' + log, KEEP], ['PFADD', 'p2:all', who],
      ['HINCRBY', 's2:' + log, 'rounds', 1], ['HINCRBY', 's2:' + log, 'secs', Math.round(secs)], ['EXPIRE', 's2:' + log, KEEP]);
    await redis(out);
    // The day a round started decides which challenges it counts for.
    const [daily] = await Promise.all([settleDaily(who, dayOf(rec.t), trimStats(b.st, secs, s, rec)), saveGhost(who, b, s, secs, now)]);
    const [rank, ...rest] = await redis([['ZREVRANK', day, member], ...BOARD()]);
    return json({ rank: rank + 1, ...board(rest), mine: daily });
  }
  return json({ error: 'bad request' }, 400);
});
