// All clan data in one go. The page polls with ?v=<version>; if nothing changed
// it only gets the version back, which keeps Redis usage tiny.
import { who, redis, pipeline, pairs, COLLECTIONS, send } from './_lib.js';

export default async function handler(req, res) {
  try {
    const u = await who(req);
    if (!u) return send(res, 401, { error: 'signed_out' });
    if (!u.allowed) return send(res, 403, { error: 'not_allowed' });
    const ver = Number(await redis('GET', 'ver')) || 0;
    if (String(req.query.v) === String(ver)) return send(res, 200, { ver });
    const out = await pipeline(COLLECTIONS.map((c) => ['HGETALL', 'c:' + c]).concat([['HGETALL', 'profiles']]));
    const cols = {};
    COLLECTIONS.forEach((c, i) => {
      const raw = pairs(out[i]); cols[c] = {};
      for (const [id, json] of Object.entries(raw)) { try { cols[c][id] = JSON.parse(json); } catch {} }
    });
    const profiles = {};
    for (const [id, json] of Object.entries(pairs(out[COLLECTIONS.length]))) { try { const p = JSON.parse(json); profiles[id] = { name: p.name || '', avatar: p.avatar || '' }; } catch {} }
    send(res, 200, { ver, cols, profiles });
  } catch (e) { send(res, 500, { error: e.message }); }
}
