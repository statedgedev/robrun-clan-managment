// One write: set (replace), update (merge) or delete a document.
// Updates use compare-and-set so two people painting the map at once don't overwrite each other.
import { who, redis, COLLECTIONS, ID_RE, canWrite, deepMerge, send } from './_lib.js';

const CAS = `local cur = redis.call('HGET', KEYS[1], ARGV[1])
if (cur == false and ARGV[2] == '') or cur == ARGV[2] then
  if ARGV[3] == '' then redis.call('HDEL', KEYS[1], ARGV[1]) else redis.call('HSET', KEYS[1], ARGV[1], ARGV[3]) end
  return redis.call('INCR', 'ver')
end
return -1`;

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST' || req.headers['x-chq'] !== '1') return send(res, 405, { error: 'bad_request' });
    const u = await who(req);
    if (!u) return send(res, 401, { error: 'signed_out' });
    const { op, col, id, data } = req.body || {};
    if (!COLLECTIONS.includes(col) || !ID_RE.test(String(id || ''))) return send(res, 400, { error: 'bad_path' });
    if (!['set', 'update', 'delete'].includes(op)) return send(res, 400, { error: 'bad_op' });
    if (!canWrite(u, col, id)) return send(res, 403, { error: 'not_allowed' });
    if (op !== 'delete' && (!data || typeof data !== 'object' || Array.isArray(data))) return send(res, 400, { error: 'bad_data' });
    if (op !== 'delete' && JSON.stringify(data).length > 200000) return send(res, 413, { error: 'too_big' });

    const key = 'c:' + col;
    for (let tries = 0; tries < 6; tries++) {
      const cur = await redis('HGET', key, id);
      let next = '';
      if (op === 'set') next = JSON.stringify(data);
      else if (op === 'update') { let old = {}; try { old = cur ? JSON.parse(cur) : {}; } catch {} next = JSON.stringify(deepMerge(old, data)); }
      const ver = await redis('EVAL', CAS, '1', key, id, cur == null ? '' : cur, next);
      if (Number(ver) >= 0) return send(res, 200, { ok: true, ver: Number(ver) });
    }
    send(res, 409, { error: 'busy' });
  } catch (e) { send(res, 500, { error: e.message }); }
}
