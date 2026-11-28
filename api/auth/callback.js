// Step 2 of Steam login: Steam sends the player back here. We ask Steam to confirm
// the reply is genuine, then sign the player in with their Steam ID.
import { baseUrl, setSession, pipeline } from '../_lib.js';

export default async function handler(req, res) {
  try {
    const q = req.query || {};
    const base = baseUrl(req);
    if (q['openid.mode'] !== 'id_res') return res.redirect(302, '/?login=cancelled');
    if (!String(q['openid.return_to'] || '').startsWith(base + '/api/auth/callback')) return res.redirect(302, '/?login=failed');
    if (q['openid.op_endpoint'] !== 'https://steamcommunity.com/openid/login') return res.redirect(302, '/?login=failed');
    const m = String(q['openid.claimed_id'] || '').match(/^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/);
    if (!m) return res.redirect(302, '/?login=failed');

    // Ask Steam whether this reply really came from Steam.
    const check = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (k.startsWith('openid.')) check.set(k, Array.isArray(v) ? v[0] : v);
    check.set('openid.mode', 'check_authentication');
    const r = await fetch('https://steamcommunity.com/openid/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: check.toString() });
    const text = await r.text();
    if (!/is_valid\s*:\s*true/.test(text)) return res.redirect(302, '/?login=failed');

    const sid = m[1];
    let profile = { name: '', avatar: '' };
    if (process.env.STEAM_API_KEY) {
      try {
        const pr = await fetch(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${encodeURIComponent(process.env.STEAM_API_KEY)}&steamids=${sid}`);
        const pl = ((await pr.json()).response || {}).players || [];
        if (pl[0]) profile = { name: String(pl[0].personaname || '').slice(0, 40), avatar: String(pl[0].avatarmedium || '') };
      } catch {}
    }
    const admins = (process.env.ADMIN_STEAM_IDS || '').split(/[\s,]+/).filter(Boolean);
    const [allowed, isAdmin] = await pipeline([['SISMEMBER', 'allowed', sid], ['SISMEMBER', 'admins', sid]]);
    const cmds = [['HSET', 'profiles', sid, JSON.stringify({ ...profile, seen: Date.now() })]];
    if (!(allowed === 1 || isAdmin === 1 || admins.includes(sid))) cmds.push(['HSET', 'pending', sid, JSON.stringify({ ...profile, ts: Date.now() })]);
    await pipeline(cmds);
    setSession(res, sid);
    res.redirect(302, '/');
  } catch (e) {
    res.status(500).send('Login failed: ' + e.message);
  }
}
