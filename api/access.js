// Clan access, admins only: who is waiting, who is in, who is an admin.
import { who, pipeline, pairs, send, refreshProfiles } from './_lib.js';

export default async function handler(req, res) {
  try {
    const u = await who(req);
    if (!u || !u.admin) return send(res, 403, { error: 'admins_only' });
    if (req.method === 'POST') {
      if (req.headers['x-chq'] !== '1') return send(res, 405, { error: 'bad_request' });
      const { action, sid } = req.body || {};
      if (!/^\d{17}$/.test(String(sid || ''))) return send(res, 400, { error: 'bad_id' });
      const envAdmins = (process.env.ADMIN_STEAM_IDS || '').split(/[\s,]+/).filter(Boolean);
      const cmds = {
        approve: [['SADD', 'allowed', sid], ['HDEL', 'pending', sid]],
        decline: [['HDEL', 'pending', sid]],
        remove: [['SREM', 'allowed', sid], ['SREM', 'admins', sid]],
        admin: [['SADD', 'allowed', sid], ['SADD', 'admins', sid], ['HDEL', 'pending', sid]],
        unadmin: [['SREM', 'admins', sid]]
      }[action];
      if (!cmds) return send(res, 400, { error: 'bad_action' });
      if ((action === 'remove' || action === 'unadmin') && (sid === u.sid || envAdmins.includes(sid))) return send(res, 400, { error: 'cannot_change_owner' });
      await pipeline(cmds);
    }
    const [pend, allowed, admins, profs] = await pipeline([['HGETALL', 'pending'], ['SMEMBERS', 'allowed'], ['SMEMBERS', 'admins'], ['HGETALL', 'profiles']]);
    const P = {}; for (const [k, v] of Object.entries(pairs(profs))) { try { P[k] = JSON.parse(v); } catch {} }
    const envAdmins = (process.env.ADMIN_STEAM_IDS || '').split(/[\s,]+/).filter(Boolean);
    await refreshProfiles([...new Set([...Object.keys(pairs(pend)), ...(allowed || []), ...(admins || []), ...envAdmins])], P);
    const pending = Object.entries(pairs(pend)).map(([sid, v]) => { let p = {}; try { p = JSON.parse(v); } catch {} const q = P[sid] || {}; return { sid, name: q.name || p.name || '', avatar: q.avatar || p.avatar || '', ts: p.ts || 0 }; });
    const ids = [...new Set([...(allowed || []), ...(admins || []), ...envAdmins])];
    const members = ids.map((sid) => ({ sid, name: (P[sid] || {}).name || '', avatar: (P[sid] || {}).avatar || '', admin: envAdmins.includes(sid) || (admins || []).includes(sid), owner: envAdmins.includes(sid) }));
    send(res, 200, { pending, members });
  } catch (e) { send(res, 500, { error: e.message }); }
}
