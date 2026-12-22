// Real counters for Don't let go. Uses the Upstash Redis REST API, no packages needed.
// GET  /api/hold                         -> { now, total, finished }
// POST /api/hold { id, act }             -> act: "start" | "beat" | "stop" | "done"
import { createHash } from 'node:crypto';

const ALIVE = 15_000;   // a holder counts as "now" for 15s after their last beat
const MIN_ROUND = 40;   // seconds a round must last before "done" is accepted
const LIMIT = 60;       // starts per minute from one network

const env = () => ({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});

async function redis(...commands) {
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

async function stats(cache) {
  const [now, total, finished] = await redis(
    ['ZCOUNT', 'holding', Date.now() - ALIVE, '+inf'], ['GET', 'total'], ['GET', 'finished']);
  return json({ now: +now, total: +total || 0, finished: +finished || 0 }, 200, cache);
}

async function guard(run) {
  if (!env().url || !env().token) return json({ error: 'database not connected' }, 503);
  try { return await run(); } catch (e) { console.error(e); return json({ error: 'unavailable' }, 502); }
}

export const GET = () => guard(() => stats('public, max-age=0, s-maxage=5'));

export const POST = request => guard(async () => {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const { id, act } = body ?? {};
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return json({ error: 'bad request' }, 400);
  const now = Date.now(), round = 'round:' + id;

  if (act === 'start') {
    // The address is hashed, used only for the rate limit, and expires after a minute.
    const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
    const rate = 'rate:' + createHash('sha256').update(ip + env().token).digest('hex').slice(0, 24);
    const [, hits] = await redis(['SET', rate, 0, 'EX', 60, 'NX'], ['INCR', rate]);
    if (hits > LIMIT) return json({ error: 'too many' }, 429);
    const [fresh] = await redis(['SET', round, now, 'EX', 300, 'NX']);
    if (fresh) await redis(['INCR', 'total'], ['ZADD', 'holding', now, id], ['ZREMRANGEBYSCORE', 'holding', 0, now - ALIVE]);
    return stats();
  }
  if (act === 'beat') {
    await redis(['ZADD', 'holding', 'XX', now, id]);
    return stats();
  }
  if (act === 'stop' || act === 'done') {
    const [started] = await redis(['GETDEL', round], ['ZREM', 'holding', id]);
    if (act === 'done' && started && now - started >= MIN_ROUND * 1000) await redis(['INCR', 'finished']);
    return stats();
  }
  return json({ error: 'bad request' }, 400);
});
