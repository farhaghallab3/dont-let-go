// Runs the Lua scripts from api/hold.js as they are written, so the tests cover the scripts themselves.
// It knows only the plain subset they use: if/end, local, return, tables, == and ~=. Anything else throws.
function lua(script, call) {
  const js = script.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    let m;
    const value = text => text.replace(/\{/g, '[').replace(/\}/g, ']').replace(/~=|==/g, op => op === '==' ? '===' : '!==')
      .replace(/\band\b/g, '&&').replace(/\bor\b/g, '||').replace(/redis\.call\(/g, 'call(').replace(/\b(KEYS|ARGV)\[(\d)\]/g, (_, t, n) => `${t}[${n - 1}]`);
    if (line === 'end') return '}';
    if ((m = /^if (.+) then$/.exec(line))) return `if (${value(m[1])}) {`;
    if ((m = /^local (\w+) = (.+)$/.exec(line))) return `const ${m[1]} = ${value(m[2])};`;
    if ((m = /^return (.+)$/.exec(line))) return `return ${value(m[1])};`;
    if (/^redis\.call\(.+\)$/.test(line)) return value(line) + ';';
    throw new Error('test Lua cannot read: ' + line);
  }).join('\n');
  // Redis gives Lua false for a missing value, and gives the caller null for false.
  return (keys, args) => new Function('KEYS', 'ARGV', 'call', js)(keys, args, (...c) => call(c) ?? false);
}

// A small in-memory stand-in for the Upstash REST API, with a clock the tests can move.
export function fakeRedis() {
  const data = new Map(), ends = new Map(), clock = { ms: Date.UTC(2026, 11, 23, 12) }, log = [];
  const seen = k => { if (ends.has(k) && ends.get(k) <= clock.ms) { data.delete(k); ends.delete(k); } return data.get(k); };
  const make = (k, v) => { if (seen(k) === undefined) data.set(k, v); return data.get(k); };
  const ranked = k => Object.entries(seen(k) || {}).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1));
  const run = ([cmd, k, ...a]) => {
    a = a.map(String);
    switch (cmd) {
      case 'EVAL': { const n = +a[0], out = lua(k, run)(a.slice(1, n + 1), a.slice(n + 1)); return out === false ? null : out; }
      case 'HEXISTS': return a[0] in (seen(k) || {}) ? 1 : 0;
      case 'GET': return seen(k) ?? null;
      case 'SET': {
        if (a.includes('NX') && seen(k) !== undefined) return null;
        data.set(k, a[0]); ends.delete(k);
        const i = a.indexOf('EX'); if (i > 0) ends.set(k, clock.ms + a[i + 1] * 1000);
        return 'OK';
      }
      case 'GETDEL': { const v = seen(k) ?? null; data.delete(k); return v; }
      case 'INCR': { const v = +(seen(k) || 0) + 1; data.set(k, String(v)); return v; }
      case 'EXPIRE': if (seen(k) === undefined) return 0; ends.set(k, clock.ms + a[0] * 1000); return 1;
      case 'HSET': { const h = make(k, {}); for (let i = 0; i < a.length; i += 2) h[a[i]] = a[i + 1]; return a.length / 2; }
      case 'HSETNX': { const h = make(k, {}); if (a[0] in h) return 0; h[a[0]] = a[1]; return 1; }
      case 'HGET': return (seen(k) || {})[a[0]] ?? null;
      case 'HGETALL': return Object.entries(seen(k) || {}).flat();
      case 'HDEL': { const h = seen(k) || {}; let n = 0; for (const f of a) if (f in h) { delete h[f]; n++; } return n; }
      case 'HINCRBY': { const h = make(k, {}); h[a[0]] = String(+(h[a[0]] || 0) + +a[1]); return +h[a[0]]; }
      case 'LPUSH': { const l = make(k, []); l.unshift(...a); return l.length; }
      case 'RPUSH': { const l = make(k, []); l.push(...a); return l.length; }
      case 'LPOP': { const l = seen(k); if (!l || !l.length) return null; return l.splice(0, +a[0]); }
      case 'LTRIM': data.set(k, +a[1] < 0 ? (seen(k) || []).slice(+a[0]) : (seen(k) || []).slice(+a[0], +a[1] + 1)); return 'OK';
      case 'LRANGE': return (seen(k) || []).slice(+a[0], +a[1] + 1);
      case 'ZADD': { const z = make(k, {}), gt = a[0] === 'GT', [n, m] = gt ? a.slice(1) : a; if (!gt || !(m in z) || +n > z[m]) z[m] = +n; return 1; }
      case 'ZCARD': return Object.keys(seen(k) || {}).length;
      case 'ZPOPMIN': { const low = ranked(k).reverse().slice(0, +(a[0] ?? 1)); for (const [m] of low) delete data.get(k)[m]; return low.flatMap(([m, n]) => [m, String(n)]); }
      case 'ZRANGE': return ranked(k).slice(+a[0], +a[1] + 1).flatMap(([m, n]) => [m, String(n)]);
      case 'ZREVRANK': { const i = ranked(k).findIndex(e => e[0] === a[0]); return i < 0 ? null : i; }
      case 'PFADD': { const h = make(k, {}), n = a[0] in h ? 0 : 1; h[a[0]] = 1; return n; }
      case 'PFCOUNT': return Object.keys(seen(k) || {}).length;
      default: throw new Error('no ' + cmd);
    }
  };
  const answer = commands => { log.push(commands); return commands.map(c => { try { return { result: run(c) }; } catch (e) { return { error: e.message }; } }); };
  return { data, clock, log, answer, seen };
}
