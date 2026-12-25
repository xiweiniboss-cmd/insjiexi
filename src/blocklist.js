import { ipLimitKey } from './ip.js';

export function createBlocklist(now = () => Date.now()) {
  // Cache only completed lookups, scoped to the binding. Never share request
  // promises between Workers events or cache a failed database read.
  const blockCaches = new WeakMap();
  return async function isBlocked(db, rawIp, deviceId, fp, sending = false) {
    if (!db?.prepare) return false;
    const ip = String(rawIp || '').trim().toLowerCase();
    const dev = String(deviceId || '').trim().toLowerCase();
    const f = String(fp || '').trim().toLowerCase();
    const conditions = [], values = [];
    for (const value of new Set([ip, ipLimitKey(ip)])) {
      if (value) { conditions.push("(type = 'ip' AND value = ?)"); values.push(value); }
    }
    if (dev) { conditions.push("(type = 'device' AND value = ?)"); values.push(dev); }
    if (/^[0-9a-f]{32}$/.test(f)) { conditions.push("(type = 'fp' AND value = ?)"); values.push(f); }
    if (!conditions.length) return false;
    let cache = blockCaches.get(db);
    if (!cache) blockCaches.set(db, cache = new Map());
    const key = JSON.stringify([ip,dev,f]);
    const hit = cache.get(key);
    if (!sending && hit && hit.until > now()) return hit.blocked;
    let timer;
    try {
      const query = db.prepare('SELECT 1 AS hit FROM blocklist WHERE ' + conditions.join(' OR ') + ' LIMIT 1').bind(...values).first();
      const row = await Promise.race([query, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('blocklist timeout')), 1500);
      })]);
      const blocked = !!row?.hit;
      if (cache.size >= 1024) cache.delete(cache.keys().next().value);
      cache.set(key, {blocked,until:now()+60000});
      return blocked;
    } catch {
      return hit?.blocked || false;
    } finally { clearTimeout(timer); }
  };
}
