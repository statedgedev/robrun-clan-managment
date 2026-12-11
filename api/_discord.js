// Discord side of Clan HQ: reads and writes the same Redis data as the website,
// and keeps pinned boards in Discord up to date.
import crypto from 'node:crypto';
import BUILTIN_BP from './_bp.js';
import { redis, pipeline, pairs, deepMerge } from './_lib.js';

export const API = process.env.DISCORD_API || 'https://discord.com/api/v10';
const TOKEN = process.env.DISCORD_BOT_TOKEN || '';
const SECRET = process.env.SESSION_SECRET || '';
export const COVER_N = 3;
const BP_CATS = ['Weapons', 'Armor', 'Vehicles', 'Tuning', 'Grow & lab', 'Tier 3 buildables', 'Plots & titles', 'Other'];
const DEFAULT_RES = ['Plants', 'Reagents', 'Cargo'];

/* ---------- Discord plumbing ---------- */
export function verifyDiscord(body, sig, ts) {
  const pub = process.env.DISCORD_PUBLIC_KEY;
  if (!pub || !sig || !ts) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pub, 'hex')]), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(ts + body), key, Buffer.from(sig, 'hex'));
  } catch { return false; }
}
export async function dapi(method, path, body) {
  if (!TOKEN) throw new Error('DISCORD_BOT_TOKEN is not set');
  const r = await fetch(API + path, { method, headers: { Authorization: 'Bot ' + TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch {}
  if (!r.ok) { const e = new Error('Discord ' + r.status + ': ' + (j && j.message || t).slice(0, 200)); e.status = r.status; throw e; }
  return j;
}
// Let work finish after the reply when the platform allows it (Vercel), otherwise wait a little.
export function later(p) {
  const ctx = globalThis[Symbol.for('@vercel/request-context')];
  const wu = ctx && ctx.get && ctx.get() && ctx.get().waitUntil;
  if (wu) { wu(p.catch(() => {})); return Promise.resolve(); }
  return Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
}

/* ---------- linking a Discord account to a Steam login ---------- */
const hmac = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url').slice(0, 32);
export function linkToken(did) { const exp = Date.now() + 30 * 60000; return did + '.' + exp + '.' + hmac('link:' + did + ':' + exp); }
export function readLinkToken(t) {
  const [did, exp, sig] = String(t || '').split('.');
  if (!/^\d{5,25}$/.test(did || '') || !(Number(exp) > Date.now()) || !SECRET) return null;
  const want = hmac('link:' + did + ':' + exp);
  return want.length === String(sig).length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig)) ? did : null;
}
const envAdmins = () => (process.env.ADMIN_STEAM_IDS || '').split(/[\s,]+/).filter(Boolean);
// Discord user -> Steam ID, only while that Steam ID is still in the clan.
export async function sidFor(did) {
  const sid = await redis('HGET', 'dlink', did);
  if (!sid) return null;
  if (envAdmins().includes(sid)) return sid;
  const [a, b] = await pipeline([['SISMEMBER', 'allowed', sid], ['SISMEMBER', 'admins', sid]]);
  return a === 1 || b === 1 ? sid : null;
}

/* ---------- clan data ---------- */
const slug = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export async function loadClan() {
  const [mem, cat, drops, cfg] = await pipeline([['HGETALL', 'c:members'], ['HGETALL', 'c:catalog'], ['HGETALL', 'c:drops'], ['HGET', 'c:config', 'main']]);
  const parse = (h) => { const o = {}; for (const [k, v] of Object.entries(pairs(h))) { try { o[k] = JSON.parse(v); } catch {} } return o; };
  const members = parse(mem), catDb = parse(cat), dropDocs = parse(drops);
  let config = {}; try { config = JSON.parse(cfg || '{}'); } catch {}
  const m = {};
  BUILTIN_BP.forEach((r, i) => { const id = slug(r[2]); m[id] = { id, cat: r[0], sub: r[1], name: r[2], tier: r[3], req: r[6], order: i }; });
  for (const [id, d] of Object.entries(catDb)) { if (d.hidden) { delete m[id]; continue; } if (!d.name && !m[id]) continue; m[id] = { order: 999, ...(m[id] || {}), ...d, id }; }
  const ci = (x) => { const i = BP_CATS.indexOf(x); return i < 0 ? 99 : i; };
  const catalog = Object.values(m).sort((a, b) => ci(a.cat) - ci(b.cat) || (a.tier || 0) - (b.tier || 0) || (a.order || 0) - (b.order || 0));
  const named = Object.entries(members).filter(([, x]) => x && x.name).map(([id, x]) => ({ id, ...x })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const drop = Object.entries(dropDocs).map(([id, x]) => ({ id, ...x })).filter((d) => d.res);
  return { members, named, catalog, drop, config, resources: config.resources && config.resources.length ? config.resources : DEFAULT_RES };
}
export const bpMatch = (e, it) => e.ref === it.id || (!e.ref && String(e.name).trim().toLowerCase() === String(it.name).trim().toLowerCase());
export const ownersOf = (c, it) => c.named.filter((m) => (m.blueprints || []).some((b) => bpMatch(b, it)));
// Groups small enough for one Discord dropdown (25 options max).
export function bpGroups(c) {
  const g = {};
  c.catalog.forEach((it) => { const k = it.cat === 'Weapons' && it.sub ? 'Weapons · ' + it.sub + 's' : (it.cat || 'Other'); (g[k] = g[k] || []).push(it); });
  return Object.entries(g).map(([name, items]) => ({ key: slug(name).slice(0, 40), name, items: items.slice(0, 25) }));
}
export function prereqName(it) { return String(it.req || '').split(' · ')[0].split(',')[0].trim().toLowerCase(); }
export function receiverFor(c, res) { return c.drop.filter((d) => d.res === res && c.members[d.to]).sort((a, b) => (b.ts || 0) - (a.ts || 0))[0] || null; }

// Same compare-and-set write the website uses, so both sides bump the version and stay in sync.
const CAS = `local cur = redis.call('HGET', KEYS[1], ARGV[1])
if (cur == false and ARGV[2] == '') or cur == ARGV[2] then
  if ARGV[3] == '' then redis.call('HDEL', KEYS[1], ARGV[1]) else redis.call('HSET', KEYS[1], ARGV[1], ARGV[3]) end
  return redis.call('INCR', 'ver')
end
return -1`;
export async function writeDoc(col, id, op, data) {
  const key = 'c:' + col;
  for (let i = 0; i < 6; i++) {
    const cur = await redis('HGET', key, id);
    let next = '';
    if (op === 'delete') next = '';
    else if (op === 'set') next = JSON.stringify(data);
    else if (op === 'update') { let old = {}; try { old = cur ? JSON.parse(cur) : {}; } catch {} next = JSON.stringify(typeof data === 'function' ? data(old) : deepMerge(old, data)); }
    if (Number(await redis('EVAL', CAS, '1', key, id, cur == null ? '' : cur, next)) >= 0) return true;
  }
  throw new Error('busy');
}

/* ---------- pinned boards ---------- */
const clip = (s, n) => (s.length > n ? s.slice(0, n - 12).replace(/[,\s]+[^,]*$/, '') + ' … and more' : s);
const tagOf = (c) => (c.config.clanTag ? c.config.clanTag + ' · ' : '');
export function bpBoard(c, base) {
  const rows = c.catalog.map((it) => ({ it, o: ownersOf(c, it) }));
  const covered = rows.filter((r) => r.o.length >= COVER_N).length;
  const none = rows.filter((r) => !r.o.length), thin = rows.filter((r) => r.o.length && r.o.length < COVER_N);
  const fields = [];
  if (thin.length) fields.push({ name: 'Only 1–2 have it (' + thin.length + ')', value: clip(thin.map((r) => '**' + r.it.name + '** · ' + r.o.map((m) => m.name).join(', ')).join('\n'), 1024) });
  if (none.length) fields.push({ name: 'Nobody has it yet (' + none.length + ')', value: clip(none.map((r) => r.it.name).join(', '), 1024) });
  return {
    embeds: [{ title: tagOf(c) + 'Blueprints', color: 0x7c5cff, description: '**' + covered + ' of ' + rows.length + '** covered (' + COVER_N + '+ players have it).\nTap **Tick mine** to update yours. It saves to Clan HQ too.', fields, footer: { text: 'Live from Clan HQ' }, timestamp: new Date().toISOString() }],
    components: [{ type: 1, components: [
      { type: 2, style: 1, label: 'Tick mine', custom_id: 'bp:mine' },
      { type: 2, style: 2, label: 'Who has it?', custom_id: 'bp:who' },
      ...(base ? [{ type: 2, style: 5, label: 'Open Clan HQ', url: base + '/#blueprints' }] : [])
    ] }]
  };
}
export function dropBoard(c, base) {
  const fields = c.resources.map((r) => { const d = receiverFor(c, r), m = d && c.members[d.to]; return { name: r, value: m ? '**' + m.name + '**' + (d.note ? '\n' + String(d.note).slice(0, 100) : '') : 'Nobody set', inline: true }; });
  return {
    embeds: [{ title: tagOf(c) + 'Drop-offs this wipe', color: 0x2f9e6b, description: 'Who to drop off to. Change it here or on the website.', fields, footer: { text: 'Live from Clan HQ' }, timestamp: new Date().toISOString() }],
    components: [{ type: 1, components: [
      { type: 2, style: 1, label: 'Set receiver', custom_id: 'dr:set' },
      { type: 2, style: 2, label: "I'll take one", custom_id: 'dr:me' },
      ...(base ? [{ type: 2, style: 5, label: 'Open Clan HQ', url: base + '/#drops' }] : [])
    ] }]
  };
}
const RENDER = { bp: bpBoard, drops: dropBoard };
// Re-render every pinned board and edit the Discord message when its content changed.
export async function refreshBoards(only) {
  if (!TOKEN) return;
  const boards = pairs(await redis('HGETALL', 'dboards'));
  const keys = Object.keys(boards).filter((k) => RENDER[k] && (!only || only.includes(k)));
  if (!keys.length) return;
  const c = await loadClan();
  await Promise.all(keys.map(async (k) => {
    let b; try { b = JSON.parse(boards[k]); } catch { return; }
    const msg = RENDER[k](c, b.base);
    const sig = crypto.createHash('sha1').update(JSON.stringify([msg.embeds[0].description, msg.embeds[0].fields, msg.components])).digest('hex');
    if (sig === b.sig) return;
    try { await dapi('PATCH', `/channels/${b.channel}/messages/${b.message}`, msg); await redis('HSET', 'dboards', k, JSON.stringify({ ...b, sig })); }
    catch (e) { if (e.status === 404) await redis('HDEL', 'dboards', k); }
  }));
}
// Which boards a website write can change.
export function boardsTouched(col, op, data) {
  if (col === 'drops') return ['drops'];
  if (col === 'catalog') return ['bp'];
  if (col === 'config') return ['bp', 'drops'];
  if (col === 'members') return op === 'delete' || !data || 'blueprints' in data || 'name' in data ? ['bp', 'drops'] : null;
  return null;
}
