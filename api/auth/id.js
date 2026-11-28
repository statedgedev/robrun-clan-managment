// Sign in by typing a Steam ID (or a steamcommunity.com/profiles/... link).
// New IDs land on the waiting list until an admin lets them in.
// Optional: set CLAN_CODE in Vercel to also require a shared clan code.
import { setSession, pipeline, send, steamProfile } from '../_lib.js';

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST' || req.headers['x-chq'] !== '1') return send(res, 405, { error: 'bad_request' });
    const raw = String((req.body || {}).id || '').trim();
    const m = raw.match(/(?:^|\/profiles\/)(7656\d{13})(?:\/|$)/) || raw.match(/^(7656\d{13})$/);
    if (!m) return send(res, 400, { error: 'That is not a Steam ID. It is 17 digits and starts with 7656.' });
    const code = process.env.CLAN_CODE;
    if (code && String((req.body || {}).code || '').trim() !== code) return send(res, 403, { error: 'Wrong clan code.' });
    const sid = m[1];
    const profile = { name: '', avatar: '', ...((await steamProfile(sid)) || {}), at: Date.now() };
    const admins = (process.env.ADMIN_STEAM_IDS || '').split(/[\s,]+/).filter(Boolean);
    const [allowed, isAdmin] = await pipeline([['SISMEMBER', 'allowed', sid], ['SISMEMBER', 'admins', sid]]);
    const cmds = [['HSET', 'profiles', sid, JSON.stringify({ ...profile, seen: Date.now() })]];
    if (!(allowed === 1 || isAdmin === 1 || admins.includes(sid))) cmds.push(['HSET', 'pending', sid, JSON.stringify({ ...profile, ts: Date.now() })]);
    await pipeline(cmds);
    setSession(res, sid);
    send(res, 200, { ok: true });
  } catch (e) { send(res, 500, { error: e.message }); }
}
