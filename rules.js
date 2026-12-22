// Rules shared by the page (index.html) and the server (api/hold.js), so both always agree.

/* ---------- days ---------- */
// The daily board and the daily challenges both turn over at midnight UTC.
export const dayOf = ms => new Date(ms).toISOString().slice(0, 10);
export const untilReset = ms => 864e5 - (ms % 864e5);

/* ---------- power-ups ---------- */
export const POWERS = {
  slow: { name: 'Slow Motion', secs: 5, weight: 3 },
  magnet: { name: 'Magnet', secs: 7, weight: 3 },
  double: { name: 'Double Score', secs: 7, weight: 3 },
  life: { name: 'Extra Life', secs: 0, weight: 1 },   // kept until it is used, one at most
};
export const POWER_FIRST = 8, POWER_GAP = 11, POWER_SPREAD = 5, POWER_STAY = 8;
export const freshPowers = () => ({ slow: 0, magnet: 0, double: 0, life: false });
export function pickPower(roll, held) {
  const list = Object.keys(POWERS).filter(k => !(k === 'life' && held.life));
  let left = roll * list.reduce((a, k) => a + POWERS[k].weight, 0);
  for (const k of list) if ((left -= POWERS[k].weight) < 0) return k;
  return list[0];
}
// Taking the same power-up again restarts its time. It never adds up.
export const takePower = (held, k) => ({ ...held, [k]: k === 'life' ? true : POWERS[k].secs });
export const tickPowers = (held, dt) => ({
  ...held, slow: Math.max(0, held.slow - dt), magnet: Math.max(0, held.magnet - dt), double: Math.max(0, held.double - dt),
});
export const points = (n, held) => n * (held.double > 0 ? 2 : 1);
// The shield goes first, then the extra life, then the round.
export function takeHit(shield, held) {
  if (shield) return { shield: false, held, used: 'shield' };
  if (held.life) return { shield: false, held: { ...held, life: false }, used: 'life' };
  return { shield: false, held, used: null };
}

/* ---------- score ---------- */
// The most a round can score. Each Double Score the server has accepted raises it by the most it could be worth.
const PER_SECOND = 4;
export const scoreCap = (secs, doubles = 0) => Math.floor(secs * PER_SECOND + 15 + doubles * POWERS.double.secs * PER_SECOND);
// Can a power-up picked up now be real? rec is what the server remembers about the round.
export function allowPower(rec, kind, now) {
  if (!Object.hasOwn(POWERS, kind) || !Number.isFinite(rec.t)) return null;
  if (now - rec.t < (POWER_FIRST - 1) * 1000) return null;
  if (rec.last && now - rec.last < (POWER_GAP - 4) * 1000) return null;
  return { ...rec, last: now, first: rec.first ?? now, ups: (rec.ups || 0) + 1, doubles: (rec.doubles || 0) + (kind === 'double' ? 1 : 0) };
}

/* ---------- recorded runs ---------- */
export const RUN_STEP = 0.2, RUN_MAX = 600, RUN_MIN_SECS = 12;   // 5 points a second, 2 minutes at most
const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const put = n => { const v = Math.min(4095, Math.max(0, Math.round(n))); return ABC[v >> 6] + ABC[v & 63]; };
const get = (s, i) => ABC.indexOf(s[i]) * 64 + ABC.indexOf(s[i + 1]);
export const packPath = list => list.slice(0, RUN_MAX).map(([x, y]) => put(x * 4095) + put(y * 4095)).join('');
export const packScores = list => list.map(put).join('');
// Returns null for anything damaged, so a bad run is skipped and never drawn.
export function openRun(run) {
  if (!run || typeof run.p !== 'string' || typeof run.q !== 'string') return null;
  if (!run.p || run.p.length % 4 || run.p.length > RUN_MAX * 4 || !run.q || run.q.length % 2 || run.q.length > 260) return null;
  if (!/^[\w-]+$/.test(run.p) || !/^[\w-]+$/.test(run.q)) return null;
  if (!Number.isInteger(run.c) || !Number.isInteger(run.s) || !(run.d > 0)) return null;
  const path = [], scores = [];
  for (let i = 0; i < run.p.length; i += 4) path.push([get(run.p, i) / 4095, get(run.p, i + 2) / 4095]);
  for (let i = 0; i < run.q.length; i += 2) scores.push(get(run.q, i));
  return { k: run.k, c: run.c, s: run.s, d: run.d, at: run.at, path, scores, end: Math.min(run.d, path.length * RUN_STEP) };
}
export function runAt(run, t) {
  if (t >= run.end) { const [x, y] = run.path.at(-1); return { x, y, s: run.s, t: run.d, over: true }; }
  const f = Math.max(0, t) / RUN_STEP, i = Math.min(run.path.length - 1, Math.floor(f)), a = run.path[i], b = run.path[i + 1] || a, m = f - i;
  return { x: a[0] + (b[0] - a[0]) * m, y: a[1] + (b[1] - a[1]) * m, s: run.scores[Math.min(run.scores.length - 1, Math.floor(t))], t, over: false };
}
// Server check: does a submitted run fit the time and score of the round?
export function checkRun(p, q, secs, score) {
  const run = openRun({ p, q, c: 0, s: score, d: secs });
  if (!run || secs < RUN_MIN_SECS) return false;
  const expect = Math.min(RUN_MAX, secs / RUN_STEP), marks = Math.min(RUN_MAX * RUN_STEP, secs);
  if (run.path.length < expect * 0.6 || run.path.length > expect + 10) return false;
  if (run.scores.length < marks * 0.6 || run.scores.length > marks + 3) return false;
  return run.scores.every((v, i) => (!i || v >= run.scores[i - 1]) && v <= score);
}
// One rival a little better than you, one from the rest. Your own runs are used only when there is nobody else's.
export function pickGhosts(runs, mine, best, now, rnd = Math.random) {
  const ok = (runs || []).map(openRun).filter(r => r && now - r.at < 14 * 864e5);
  const others = ok.filter(r => r.k !== mine), pool = others.length ? others : ok;
  const first = pool.filter(r => r.s > best).sort((a, b) => a.s - b.s)[0] || [...pool].sort((a, b) => b.s - a.s)[0];
  if (!first) return [];
  const rest = pool.filter(r => r !== first);
  return rest.length ? [first, rest[Math.floor(rnd() * rest.length)]] : [first];
}

/* ---------- daily challenges ---------- */
const POOLS = [
  [['time', 30], ['time', 40], ['dots', 15], ['dots', 20], ['close', 3]],
  [['time', 60], ['score', 100], ['score', 140], ['blast', 3], ['clean', 30], ['close', 6]],
  [['time', 90], ['score', 220], ['score', 280], ['pure', 60], ['clean', 45], ['dots', 45]],
];
function mix(text) { let h = 2166136261; for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); h ^= h >>> 13; h = Math.imul(h, 1540483477); return (h ^ (h >>> 15)) >>> 0; }
// The date alone decides the three challenges, so everyone gets the same ones.
export function dailyFor(day) {
  const out = [];
  POOLS.forEach((pool, i) => {
    const list = pool.filter(([kind]) => !out.some(o => o.kind === kind)), [kind, n] = list[mix(day + ':' + i) % list.length];
    out.push({ kind, n });
  });
  return out;
}
export const dailyText = ({ kind, n }) => ({
  time: `Survive ${n} seconds`, dots: `Collect ${n} dots in one round`, close: `Get ${n} close calls in one round`,
  score: `Score ${n} in one round`, blast: `Set off ${n} blasts in one round`,
  clean: `Last ${n} seconds without being hit`, pure: `Last ${n} seconds without a power-up`,
})[kind];
export const dailyProgress = ({ kind, n }, stat) => Math.min(n, Math.max(0, Math.floor(stat[kind] || 0)));
// Trim what the page reports to what is possible in the time the server measured.
export function trimStats(st, secs, score, rec) {
  const num = (v, max) => (Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), Math.floor(max)) : 0);
  const s = st && typeof st === 'object' ? st : {}, dots = num(s.dots, secs * 1.8 + 3);
  return {
    time: Math.floor(secs), score, dots, close: num(s.close, secs * 0.8 + 2), blast: num(s.blast, dots / 8), clean: num(s.clean, secs),
    pure: num(s.pure, rec.first ? (rec.first - rec.t) / 1000 : secs),
  };
}

/* ---------- rewards ---------- */
// One star per finished challenge. Stars are never spent, they open skins.
export const SKINS = [['Classic', 0], ['Donut', 1], ['Target', 3], ['Split', 6], ['Orbit', 10], ['Petal', 15], ['Comet', 21]].map(([name, stars]) => ({ name, stars }));
