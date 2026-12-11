// One write: set (replace), update (merge) or delete a document.
// Updates use compare-and-set so two people painting the map at once don't overwrite each other.
import { who, redis, pipeline, pairs, COLLECTIONS, ID_RE, canWrite, deepMerge, send } from './_lib.js';
import { refreshBoards, boardsTouched } from './_discord.js';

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

    // The map: players may only paint for themselves, their squad, their group or an enemy clan,
    // and only over settlements that are empty, enemy-held or already theirs.
    let mapCheck = null;
    if (col === 'world' && id === 'owners' && !u.admin) {
      if (op === 'delete' || Object.keys(data).some((k) => k !== 'o') || !data.o || typeof data.o !== 'object') return send(res, 403, { error: 'not_allowed' });
      const [sq, mem, gr] = await pipeline([['HGETALL', 'c:squads'], ['HGETALL', 'c:members'], ['HGETALL', 'c:groups']]);
      const squads = {}; for (const [k, v] of Object.entries(pairs(sq))) { try { squads[k] = JSON.parse(v); } catch {} }
      const members = pairs(mem), groups = pairs(gr);
      const mySq = Object.keys(squads).find((k) => squads[k].roster && squads[k].roster[u.sid]);
      const mine = new Set(['p:' + u.sid]);
      if (mySq) { mine.add('s:' + mySq); if (squads[mySq].group) mine.add('g:' + squads[mySq].group); }
      const exists = (o) => !o || o === 'c' || (o[0] === 'p' && members[o.slice(2)]) || (o[0] === 's' && squads[o.slice(2)]) || (o[0] === 'g' && groups[o.slice(2)]) || o[0] === 'e';
      const okNew = (v) => v == null || mine.has(v) || /^e:[A-Za-z0-9_\-]+$/.test(v);
      const okOld = (v) => v == null || !exists(v) || v[0] === 'e' || mine.has(v);
      mapCheck = (old) => Object.entries(data.o).every(([k, v]) => okNew(v) && okOld(((old || {}).o || {})[k]));
    }
    const key = 'c:' + col;
    for (let tries = 0; tries < 6; tries++) {
      const cur = await redis('HGET', key, id);
      if (mapCheck && op === 'set' && cur) return send(res, 403, { error: 'not_allowed' });
      if (mapCheck) { let old = {}; try { old = cur ? JSON.parse(cur) : {}; } catch {} if (!mapCheck(old)) return send(res, 403, { error: 'not_allowed' }); }
      let next = '';
      if (op === 'set') next = JSON.stringify(data);
      else if (op === 'update') { let old = {}; try { old = cur ? JSON.parse(cur) : {}; } catch {} next = JSON.stringify(deepMerge(old, data)); }
      const ver = await redis('EVAL', CAS, '1', key, id, cur == null ? '' : cur, next);
      if (Number(ver) >= 0) {
        // Keep the Discord boards in step with the website (skipped when no board uses this data).
        const touched = process.env.DISCORD_BOT_TOKEN ? boardsTouched(col, op, data) : null;
        if (touched) await Promise.race([refreshBoards(touched).catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
        return send(res, 200, { ok: true, ver: Number(ver) });
      }
    }
    send(res, 409, { error: 'busy' });
  } catch (e) { send(res, 500, { error: e.message }); }
}
