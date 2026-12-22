// Live arena for Don't let go. Uses the Upstash Redis REST API, no packages needed.
// GET  /api/hold                                  -> who is playing, last runs, today's top, total
// POST /api/hold { act, id, pid, c, x, y, s, ... } -> act: "start" | "beat" | "stop"
// POST /api/hold { act: "visit", pid, ref }       -> counts a visit
// GET  /api/hold?stats                            -> totals for stats.html
// Names travel as a number (c) that the page turns into words, so nobody can send their own text.
import { createHash } from 'node:crypto';

const STALE = 5_000;   // a player leaves the arena 5s after their last beat
const NAMES = 1600;    // 40 x 40 words in index.html
const LIMIT = 60;      // starts per minute from one network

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

const json = (body, status = 200, cache = 'no-store') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': cache } });
const today = () => 'day:' + new Date().toISOString().slice(0, 10);

function arena(flat, skip) {
  const live = [], old = [], now = Date.now();
  for (let i = 0; i < (flat || []).length; i += 2) {
    const p = JSON.parse(flat[i + 1]);
    if (now - p.at > STALE) old.push(flat[i]);
    else if (flat[i] !== skip) live.push({ k: flat[i], c: p.c, x: p.x, y: p.y, s: p.s });
  }
  return { live: live.sort((a, b) => b.s - a.s).slice(0, 12), old };
}
const BOARD = () => [['LRANGE', 'recent', 0, 11], ['ZRANGE', today(), 0, 4, 'REV', 'WITHSCORES'], ['GET', 'total']];
function board([recent, top, total]) {
  const list = [];
  for (let i = 0; i < top.length; i += 2) { const [k, c] = top[i].split(':'); list.push({ k, c: +c, s: +top[i + 1] }); }
  return { recent: recent.map(r => JSON.parse(r)), top: list, total: +total || 0 };
}

// Visitor numbers. People are counted with HyperLogLog, so only an estimate of the count is kept, not a list of IDs.
const cairo = ago => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(Date.now() - ago * 864e5);
const KEEP = 60 * 86400;
const SOURCES = [['reddit', /reddit|redd\.it/], ['x', /(^|\.)(x|twitter)\.com$|^t\.co$/], ['hackernews', /ycombinator/], ['facebook', /facebook|fb\./],
  ['instagram', /instagram/], ['whatsapp', /whatsapp/], ['linkedin', /linkedin|lnkd/], ['github', /github/], ['google', /google\./], ['itch', /itch\.io/]];
const BOT = /bot|crawl|spider|headless|preview|vercel|lighthouse|scan|curl|python|monitor/i;
async function visit(request, b) {
  if (BOT.test(request.headers.get('user-agent') || '')) return json({ ok: true });
  const who = hash(b.pid), day = cairo(0), rate = 'vrate:' + hash((request.headers.get('x-forwarded-for') || '').split(',')[0].trim());
  const [, hits] = await redis([['SET', rate, 0, 'EX', 60, 'NX'], ['INCR', rate]]);
  if (hits > LIMIT) return json({ error: 'too many' }, 429);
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

async function guard(run) {
  if (!env().url || !env().token) return json({ error: 'database not connected' }, 503);
  try { return await run(); } catch (e) { console.error(e); return json({ error: 'unavailable' }, 502); }
}

export const GET = request => guard(async () => {
  if (new URL(request.url, 'http://x').searchParams.has('stats')) return stats();
  const [flat, ...rest] = await redis([['HGETALL', 'arena'], ...BOARD()]);
  return json({ live: arena(flat).live, ...board(rest) }, 200, 'public, max-age=0, s-maxage=2');
});

export const POST = request => guard(async () => {
  let b;
  try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const uuid = /^[0-9a-f-]{36}$/, unit = v => Number.isFinite(v) && v >= 0 && v <= 1;
  if (b && b.act === 'visit' && uuid.test(b.pid)) return visit(request, b);
  if (!b || !uuid.test(b.id) || !uuid.test(b.pid) || !Number.isInteger(b.c) || b.c < 0 || b.c >= NAMES
    || !unit(b.x) || !unit(b.y) || !Number.isInteger(b.s) || b.s < 0) return json({ error: 'bad request' }, 400);
  const now = Date.now(), key = hash(b.id), who = hash(b.pid), round = 'round:' + key;
  const state = s => ['HSET', 'arena', key, JSON.stringify({ c: b.c, x: b.x, y: b.y, s, at: now })];

  if (b.act === 'start') {
    // The address is hashed, used only for the rate limit, and expires after a minute.
    const rate = 'rate:' + hash((request.headers.get('x-forwarded-for') || '').split(',')[0].trim());
    const [, hits] = await redis([['SET', rate, 0, 'EX', 60, 'NX'], ['INCR', rate]]);
    if (hits > LIMIT) return json({ error: 'too many' }, 429);
    const [fresh, flat] = await redis([['SET', round, now, 'EX', 900, 'NX'], ['HGETALL', 'arena']]);
    if (!fresh) return json({ error: 'bad request' }, 400);
    const { live, old } = arena(flat, key);
    await redis([state(0), ['INCR', 'total'], ...(old.length ? [['HDEL', 'arena', ...old]] : [])]);
    return json({ live, who });
  }

  if (b.act === 'beat') {
    const [flat, hits] = await redis([['HGETALL', 'arena'], ['LPOP', 'hits:' + key, 5], state(b.s)]);
    const { live } = arena(flat, key), h = b.hit;
    if (h && [0, 1, 2].includes(h.k) && live.some(p => p.k === h.to))
      await redis([['RPUSH', 'hits:' + h.to, JSON.stringify({ k: h.k, c: b.c, from: key })], ['EXPIRE', 'hits:' + h.to, 6]]);
    return json({ live, hits: (hits || []).map(x => JSON.parse(x)) });
  }

  if (b.act === 'stop') {
    const [started] = await redis([['GETDEL', round], ['HDEL', 'arena', key]]);
    if (!started) return json({ error: 'bad request' }, 400);
    // A score cannot be higher than the time really played allows.
    const secs = (now - started) / 1000, s = Math.min(b.s, Math.floor(secs * 4 + 15)), day = today(), member = who + ':' + b.c;
    const out = [['ZADD', day, 'GT', s, member], ['EXPIRE', day, 172800],
      ['LPUSH', 'recent', JSON.stringify({ k: who, c: b.c, s, d: Math.round(secs) })], ['LTRIM', 'recent', 0, 11]];
    if (typeof b.by === 'string' && /^[0-9a-f]{12}$/.test(b.by) && b.by !== key)
      out.push(['RPUSH', 'hits:' + b.by, JSON.stringify({ ko: 1, c: b.c })], ['EXPIRE', 'hits:' + b.by, 6]);
    if (secs < 3) out.splice(2, 2);
    const log = cairo(0);
    out.push(['PFADD', 'p2:' + log, who], ['EXPIRE', 'p2:' + log, KEEP], ['PFADD', 'p2:all', who],
      ['HINCRBY', 's2:' + log, 'rounds', 1], ['HINCRBY', 's2:' + log, 'secs', Math.round(secs)], ['EXPIRE', 's2:' + log, KEEP]);
    await redis(out);
    const [rank, ...rest] = await redis([['ZREVRANK', day, member], ...BOARD()]);
    return json({ rank: rank + 1, ...board(rest) });
  }
  return json({ error: 'bad request' }, 400);
});
