// Shared helpers for the Clan HQ API: Redis (Upstash REST), sessions, access rules.
import crypto from 'node:crypto';

/* ---------- Redis over Upstash REST (no npm packages needed) ---------- */
const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const R_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

export async function redis(...cmd) {
  if (!R_URL || !R_TOKEN) throw new Error('Redis is not connected. Add Upstash Redis to the project in Vercel.');
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
export async function pipeline(cmds) {
  if (!R_URL || !R_TOKEN) throw new Error('Redis is not connected. Add Upstash Redis to the project in Vercel.');
  const r = await fetch(R_URL.replace(/\/$/, '') + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds) });
  const j = await r.json();
  return j.map((x) => { if (x.error) throw new Error(x.error); return x.result; });
}
// Redis HGETALL comes back as a flat [field, value, field, value] list over REST.
export function pairs(list) {
  const o = {};
  if (Array.isArray(list)) for (let i = 0; i < list.length; i += 2) o[list[i]] = list[i + 1];
  else if (list && typeof list === 'object') Object.assign(o, list);
  return o;
}

/* ---------- sessions: signed cookie, no server storage ---------- */
const COOKIE = 'chq';
const SECRET = process.env.SESSION_SECRET || '';
const b64 = (s) => Buffer.from(s).toString('base64url');
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');

export function setSession(res, sid) {
  if (!SECRET || SECRET.length < 24) throw new Error('SESSION_SECRET is missing or too short (use 32+ random characters).');
  const body = b64(JSON.stringify({ sid, exp: Date.now() + 30 * 864e5 }));
  res.setHeader('Set-Cookie', `${COOKIE}=${body}.${sign(body)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`);
}
export function clearSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}
export function readSession(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!raw || !SECRET) return null;
  const [body, sig] = raw.slice(COOKIE.length + 1).split('.');
  if (!body || !sig) return null;
  const want = sign(body);
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}

/* ---------- who is this, and what may they do ---------- */
const envAdmins = () => (process.env.ADMIN_STEAM_IDS || '').split(/[\s,]+/).filter(Boolean);

export async function who(req) {
  const s = readSession(req);
  if (!s) return null;
  const [isMember, isAdmin, prof] = await pipeline([['SISMEMBER', 'allowed', s.sid], ['SISMEMBER', 'admins', s.sid], ['HGET', 'profiles', s.sid]]);
  const admin = envAdmins().includes(s.sid) || isAdmin === 1;
  let p = {}; try { p = JSON.parse(prof || '{}'); } catch {}
  return { sid: s.sid, admin, owner: envAdmins().includes(s.sid), allowed: admin || isMember === 1, name: p.name || '', avatar: p.avatar || '' };
}
export function baseUrl(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  return `${proto}://${host}`;
}

/* ---------- data rules (mirror the Claude version) ---------- */
export const COLLECTIONS = ['config', 'members', 'ranks', 'groups', 'squads', 'world', 'catalog', 'bpplan', 'drops', 'enemies', 'targets', 'tasks'];
const ADMIN_ONLY = ['config', 'ranks', 'catalog'];
export function canWrite(u, col, id) {
  if (!u || !u.allowed) return false;
  if (u.admin) return true;
  if (ADMIN_ONLY.includes(col)) return false;
  if (col === 'world' && id === 'layout') return false;
  if (col === 'members') return id === u.sid;
  return true;
}
export const ID_RE = /^[A-Za-z0-9_\-:.]{1,80}$/;

export function deepMerge(a, b) {
  const out = (a && typeof a === 'object' && !Array.isArray(a)) ? { ...a } : {};
  for (const [k, v] of Object.entries(b || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (v.__delete__ === true) { delete out[k]; continue; }
      out[k] = deepMerge(out[k], v);
    } else out[k] = v;
  }
  return out;
}

export function send(res, status, obj) {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(obj);
}

/* ---------- Steam names and avatars ---------- */
// Uses the Steam Web API when STEAM_API_KEY is set, otherwise the public profile XML (no key needed).
export async function steamProfile(sid) {
  try {
    if (process.env.STEAM_API_KEY) {
      const r = await fetch(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${encodeURIComponent(process.env.STEAM_API_KEY)}&steamids=${sid}`);
      const p = (((await r.json()).response || {}).players || [])[0];
      if (p) return { name: String(p.personaname || '').slice(0, 40), avatar: String(p.avatarmedium || '') };
    }
    const r = await fetch(`https://steamcommunity.com/profiles/${sid}/?xml=1`, { headers: { 'User-Agent': 'ClanHQ/1.0' } });
    const x = await r.text();
    const pick = (tag) => { const m = x.match(new RegExp('<' + tag + '>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</' + tag + '>')); return m ? m[1].trim() : ''; };
    const name = pick('steamID'), avatar = pick('avatarMedium');
    if (name || avatar) return { name: name.slice(0, 40), avatar: /^https:\/\//.test(avatar) ? avatar : '' };
  } catch {}
  return null;
}
// Fill in missing or day-old names/avatars for these Steam IDs; returns the updated profile map.
export async function refreshProfiles(ids, P) {
  const stale = ids.filter((id) => !P[id] || !P[id].name || !P[id].at || Date.now() - P[id].at > 864e5).slice(0, 25);
  if (!stale.length) return P;
  const got = await Promise.all(stale.map((id) => steamProfile(id)));
  const cmds = [];
  stale.forEach((id, i) => { if (got[i]) { P[id] = { ...(P[id] || {}), ...got[i], at: Date.now() }; cmds.push(['HSET', 'profiles', id, JSON.stringify(P[id])]); } });
  if (cmds.length) await pipeline(cmds);
  return P;
}
