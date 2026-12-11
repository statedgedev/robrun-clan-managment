// Discord bot for Clan HQ, running on the same server and data as the website.
//   POST from Discord (signed)  -> slash commands, buttons and dropdowns
//   POST from the website        -> link a Discord account to the signed-in Steam login
//   GET  /api/discord?setup=1    -> owner only: register the slash commands, get the invite link
import { who, redis, pipeline } from './_lib.js';
import { verifyDiscord, dapi, later, linkToken, readLinkToken, sidFor, loadClan, ownersOf, bpMatch, bpGroups, prereqName, receiverFor, writeDoc, bpBoard, dropBoard, refreshBoards, COVER_N } from './_discord.js';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const asReq = (request) => ({ headers: { cookie: request.headers.get('cookie') || '' } });
const EPH = 64;
const reply = (data) => json({ type: 4, data: { flags: EPH, allowed_mentions: { parse: [] }, ...data } });
const update = (data) => json({ type: 7, data: { allowed_mentions: { parse: [] }, ...data } });
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = (s) => String(s || '').replace(/([*_`~|>\\])/g, '\\$1');

const COMMANDS = [
  { name: 'bp', description: 'Who in the clan has a blueprint', options: [{ type: 3, name: 'name', description: 'Blueprint name', required: true, autocomplete: true }] },
  { name: 'dropoff', description: 'Who to drop plants, reagents and cargo off to this wipe' },
  { name: 'link', description: 'Link your Discord to your Clan HQ login' },
  { name: 'board', description: 'Post a live Clan HQ board in this channel', default_member_permissions: '32', dm_permission: false,
    options: [{ type: 3, name: 'which', description: 'Which board', required: true, choices: [{ name: 'Blueprints', value: 'bp' }, { name: 'Drop-offs', value: 'drops' }] }] }
];
const PERMS = 1024 + 2048 + 16384 + 65536; // view channel, send messages, embed links, read history

/* ---------- website: owner setup page ---------- */
export async function GET(request) {
  const u = await who(asReq(request));
  const page = (title, body) => new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Discord setup</title><style>body{font:15px system-ui,sans-serif;background:#0f1217;color:#eef1f5;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}main{max-width:460px;background:#181c23;border:1px solid #232a35;border-radius:14px;padding:24px;display:grid;gap:12px}h1{margin:0;font-size:1.3rem}p{margin:0;color:#b4bdca;line-height:1.5}a.b{display:inline-block;background:#5865f2;color:#fff;text-decoration:none;font-weight:600;padding:10px 16px;border-radius:9px;text-align:center}code{background:#0f1217;padding:2px 6px;border-radius:5px}</style><main><h1>' + title + '</h1>' + body + '</main>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  if (!u || !u.owner) return page('Owner only', '<p>Sign in to Clan HQ with the owner account first.</p>');
  const app = process.env.DISCORD_APP_ID, missing = ['DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY', 'DISCORD_BOT_TOKEN'].filter((k) => !process.env[k]);
  if (missing.length) return page('Almost there', '<p>Add these in Vercel → Settings → Environment Variables, then redeploy:</p><p>' + missing.map((k) => '<code>' + k + '</code>').join(' ') + '</p>');
  // Add or update only our commands; an existing bot keeps its own.
  try { for (const c of COMMANDS) await dapi('POST', `/applications/${app}/commands`, c); }
  catch (e) { return page('Could not register commands', '<p>' + esc(e.message) + '</p><p>Check that the bot token and application ID are from the same Discord application.</p>'); }
  const origin = new URL(request.url).origin;
  return page('Discord bot is ready', '<p>Commands are registered: <code>/bp</code> <code>/dropoff</code> <code>/link</code> <code>/board</code>.</p>' +
    '<p>1. Add the bot to your Discord server:</p><a class="b" href="https://discord.com/oauth2/authorize?client_id=' + encodeURIComponent(app) + '&scope=bot%20applications.commands&permissions=' + PERMS + '" target="_blank" rel="noopener">Add bot to server</a>' +
    '<p>2. In the Discord developer portal, set <b>Interactions Endpoint URL</b> to <code>' + esc(origin) + '/api/discord</code></p>' +
    '<p>3. In the channel you want, type <code>/board</code> and pick Blueprints, then again for Drop-offs. Pin them.</p>');
}

/* ---------- POST: Discord interactions, or a link request from the website ---------- */
export async function POST(request) {
  const body = await request.text();
  const sig = request.headers.get('x-signature-ed25519');
  if (!sig) return linkFromSite(request, body);
  if (!verifyDiscord(body, sig, request.headers.get('x-signature-timestamp'))) return new Response('bad signature', { status: 401 });
  let it; try { it = JSON.parse(body); } catch { return new Response('bad body', { status: 400 }); }
  if (it.type === 1) return json({ type: 1 });
  const base = new URL(request.url).origin;
  try {
    if (it.type === 4) return await autocomplete(it);
    if (it.type === 2) return await command(it, base);
    if (it.type === 3) return await component(it, base);
  } catch (e) { return reply({ content: 'Something went wrong: ' + String(e.message).slice(0, 150) }); }
  return reply({ content: 'Unknown action.' });
}

async function linkFromSite(request, body) {
  if (request.headers.get('x-chq') !== '1') return json({ error: 'bad_request' }, 405);
  const u = await who(asReq(request));
  if (!u || !u.allowed) return json({ error: 'signed_out' }, 401);
  let token = ''; try { token = JSON.parse(body).token; } catch {}
  const did = readLinkToken(token);
  if (!did) return json({ error: 'This link has run out. Click the button in Discord again.' }, 400);
  const [oldDid, oldSid] = await pipeline([['HGET', 'dlinkr', u.sid], ['HGET', 'dlink', did]]);
  const cmds = [];
  if (oldDid && oldDid !== did) cmds.push(['HDEL', 'dlink', oldDid]);
  if (oldSid && oldSid !== u.sid) cmds.push(['HDEL', 'dlinkr', oldSid]);
  cmds.push(['HSET', 'dlink', did, u.sid], ['HSET', 'dlinkr', u.sid, did]);
  await pipeline(cmds);
  return json({ ok: true });
}

const userOf = (it) => (it.member && it.member.user) || it.user || {};
function linkPrompt(it, base) {
  return { content: 'Link your Discord to Clan HQ first. It takes one click, and you only do it once.', components: [{ type: 1, components: [{ type: 2, style: 5, label: 'Link my account', url: base + '/?link=' + linkToken(userOf(it).id) }] }] };
}

/* ---------- slash commands ---------- */
function autocomplete(it) {
  return (async () => {
    const q = String(((it.data.options || [])[0] || {}).value || '').toLowerCase();
    const c = await loadClan();
    const hits = c.catalog.filter((x) => x.name.toLowerCase().includes(q)).slice(0, 25);
    return json({ type: 8, data: { choices: hits.map((x) => ({ name: x.name.slice(0, 100), value: x.id })) } });
  })();
}
async function command(it, base) {
  const name = it.data.name, opt = Object.fromEntries((it.data.options || []).map((o) => [o.name, o.value]));
  if (name === 'link') return reply(linkPrompt(it, base));
  if (name === 'bp') {
    const c = await loadClan();
    const item = c.catalog.find((x) => x.id === opt.name) || c.catalog.find((x) => x.name.toLowerCase() === String(opt.name).toLowerCase());
    if (!item) return reply({ content: 'No blueprint called "' + md(opt.name) + '".' });
    return reply(await bpCard(c, item, await sidFor(userOf(it).id)));
  }
  if (name === 'dropoff') {
    const c = await loadClan();
    return reply({ content: c.resources.map((r) => { const d = receiverFor(c, r); return '**' + md(r) + '** → ' + (d ? md(c.members[d.to].name) : 'nobody set'); }).join('\n') });
  }
  if (name === 'board') {
    const which = opt.which === 'drops' ? 'drops' : 'bp';
    const c = await loadClan();
    const msg = (which === 'bp' ? bpBoard : dropBoard)(c, base);
    let posted;
    try { posted = await dapi('POST', `/channels/${it.channel_id}/messages`, msg); }
    catch (e) { return reply({ content: 'I could not post here. Give the bot permission to send messages and embed links in this channel. (' + e.message + ')' }); }
    const old = await redis('HGET', 'dboards', which);
    await redis('HSET', 'dboards', which, JSON.stringify({ channel: it.channel_id, message: posted.id, base, sig: '' }));
    if (old) { try { const o = JSON.parse(old); if (o.message !== posted.id) await dapi('DELETE', `/channels/${o.channel}/messages/${o.message}`); } catch {} }
    return reply({ content: 'Board posted. It updates by itself when anyone changes things here or on the website. Pin it so people find it.' });
  }
  return reply({ content: 'Unknown command.' });
}

/* ---------- blueprints ---------- */
async function bpCard(c, item, sid) {
  const o = ownersOf(c, item), mine = sid && o.some((m) => m.id === sid);
  const status = o.length >= COVER_N ? 'Covered' : o.length ? 'Only ' + o.length + ' of ' + COVER_N : 'Nobody has it';
  return {
    content: '**' + md(item.name) + '** · ' + status + '\n' + (o.length ? o.map((m) => md(m.name)).join(', ') : 'Nobody in the clan has ticked it.'),
    components: [{ type: 1, components: [{ type: 2, style: mine ? 2 : 3, label: mine ? 'Untick, I don\'t have it' : 'I have it', custom_id: 'bp:tog:' + item.id }] }]
  };
}
// Tick or untick blueprints, keeping the same rules as the website:
// ticking adds the earlier Mk's it needs, unticking removes the ones that need it.
function applyBp(c, list, add, remove) {
  const byName = {}; c.catalog.forEach((x) => { byName[x.name.toLowerCase()] = x; });
  const parent = (x) => byName[prereqName(x)] || null;
  const added = [];
  if (remove.length) {
    const drop = new Set(remove);
    for (let changed = true, g = 0; changed && g < 20; g++) { changed = false; c.catalog.forEach((x) => { const p = parent(x); if (p && drop.has(p.id) && !drop.has(x.id)) { drop.add(x.id); changed = true; } }); }
    list = list.filter((b) => !c.catalog.some((x) => drop.has(x.id) && bpMatch(b, x)));
  }
  add.forEach((id) => {
    let x = c.catalog.find((y) => y.id === id), g = 0;
    while (x && g++ < 20) { if (!list.some((b) => bpMatch(b, x))) { list.push({ id: newId(), ref: x.id, name: x.name }); if (x.id !== id) added.push(x.name); } x = parent(x); }
  });
  return { list, added };
}
async function saveBp(c, sid, add, remove) {
  let extra = [];
  await writeDoc('members', sid, 'update', (old) => { const r = applyBp(c, (old.blueprints || []).slice(), add, remove); extra = r.added; return { ...old, blueprints: r.list }; });
  later(refreshBoards(['bp']));
  return extra;
}
function groupSelect(c, mode) {
  return { type: 1, components: [{ type: 3, custom_id: 'bp:g:' + mode, placeholder: 'Pick a category', options: bpGroups(c).map((g) => ({ label: g.name.slice(0, 100), value: g.key, description: g.items.length + ' blueprints' })) }] };
}
function mineSelect(c, sid, gk) {
  const g = bpGroups(c).find((x) => x.key === gk); if (!g) return null;
  const m = c.members[sid] || {};
  return { type: 1, components: [{ type: 3, custom_id: 'bp:set:' + gk, placeholder: 'Tick the ones you have', min_values: 0, max_values: g.items.length,
    options: g.items.map((x) => ({ label: x.name.slice(0, 100), value: x.id, default: (m.blueprints || []).some((b) => bpMatch(b, x)), description: (ownersOf(c, x).length + ' in clan').slice(0, 100) })) }] };
}
function whoSelect(c, gk) {
  const g = bpGroups(c).find((x) => x.key === gk); if (!g) return null;
  return { type: 1, components: [{ type: 3, custom_id: 'bp:show:' + gk, placeholder: 'Pick a blueprint', options: g.items.map((x) => { const n = ownersOf(c, x).length; return { label: x.name.slice(0, 100), value: x.id, description: n >= COVER_N ? 'Covered · ' + n + ' have it' : n ? n + ' of ' + COVER_N + ' have it' : 'Nobody has it' }; }) }] };
}

/* ---------- buttons and dropdowns ---------- */
async function component(it, base) {
  const id = String(it.data.custom_id || ''), vals = it.data.values || [];
  const p = id.split(':');
  const needSid = async () => sidFor(userOf(it).id);
  const fresh = !(it.message && it.message.flags & EPH); // clicked on a public board -> answer privately

  if (id === 'bp:mine' || id === 'bp:who') {
    const mode = p[1], sid = mode === 'mine' ? await needSid() : null;
    if (mode === 'mine' && !sid) return reply(linkPrompt(it, base));
    return reply({ content: mode === 'mine' ? 'Which category?' : 'Look up a blueprint:', components: [groupSelect(await loadClan(), mode)] });
  }
  if (p[0] === 'bp' && p[1] === 'g') {
    const c = await loadClan(), gk = vals[0];
    if (p[2] === 'mine') {
      const sid = await needSid(); if (!sid) return update(linkPrompt(it, base));
      const g = bpGroups(c).find((x) => x.key === gk);
      return update({ content: '**' + md(g ? g.name : gk) + '**: tick the ones you have, untick the rest, then click outside the list.', components: [mineSelect(c, sid, gk), groupSelect(c, 'mine')].filter(Boolean) });
    }
    return update({ content: 'Pick a blueprint:', components: [whoSelect(c, gk), groupSelect(c, 'who')].filter(Boolean) });
  }
  if (p[0] === 'bp' && p[1] === 'set') {
    const sid = await needSid(); if (!sid) return update(linkPrompt(it, base));
    let c = await loadClan();
    const g = bpGroups(c).find((x) => x.key === p[2]); if (!g) return update({ content: 'That category is gone. Start again from the board.', components: [] });
    const m = c.members[sid] || {}, has = (x) => (m.blueprints || []).some((b) => bpMatch(b, x));
    const pick = new Set(vals);
    const add = g.items.filter((x) => pick.has(x.id) && !has(x)).map((x) => x.id), remove = g.items.filter((x) => !pick.has(x.id) && has(x)).map((x) => x.id);
    const extra = add.length || remove.length ? await saveBp(c, sid, add, remove) : [];
    c = await loadClan();
    const mine = g.items.filter((x) => (c.members[sid].blueprints || []).some((b) => bpMatch(b, x))).length;
    return update({ content: 'Saved. You have **' + mine + ' of ' + g.items.length + '** in ' + md(g.name) + '.' + (extra.length ? '\nAlso ticked what they need first: ' + extra.map(md).join(', ') + '.' : '') + (remove.length ? '\nUnticked ' + remove.length + '.' : ''), components: [mineSelect(c, sid, p[2]), groupSelect(c, 'mine')].filter(Boolean) });
  }
  if (p[0] === 'bp' && p[1] === 'show') {
    const c = await loadClan(), item = c.catalog.find((x) => x.id === vals[0]);
    if (!item) return update({ content: 'Not found.', components: [] });
    const card = await bpCard(c, item, await needSid());
    return update({ content: card.content, components: [...card.components, whoSelect(c, p[2]), groupSelect(c, 'who')].filter(Boolean) });
  }
  if (p[0] === 'bp' && p[1] === 'tog') {
    const sid = await needSid(); if (!sid) return (fresh ? reply : update)(linkPrompt(it, base));
    let c = await loadClan(); const item = c.catalog.find((x) => x.id === p[2]);
    if (!item) return update({ content: 'Not found.', components: [] });
    const had = ((c.members[sid] || {}).blueprints || []).some((b) => bpMatch(b, item));
    const extra = await saveBp(c, sid, had ? [] : [item.id], had ? [item.id] : []);
    c = await loadClan();
    const card = await bpCard(c, item, sid);
    if (extra.length) card.content += '\nAlso ticked what it needs first: ' + extra.map(md).join(', ') + '.';
    return (fresh ? reply : update)(card);
  }

  /* drop-offs */
  if (id === 'dr:set' || id === 'dr:me') {
    const sid = await needSid(); if (!sid) return reply(linkPrompt(it, base));
    const c = await loadClan();
    return reply({ content: id === 'dr:me' ? 'What will you receive?' : 'Which resource?', components: [{ type: 1, components: [{ type: 3, custom_id: id === 'dr:me' ? 'dr:take' : 'dr:res', placeholder: 'Pick one', options: c.resources.slice(0, 25).map((r) => { const d = receiverFor(c, r); return { label: r.slice(0, 100), value: r.slice(0, 100), description: d ? 'Now: ' + String(c.members[d.to].name).slice(0, 80) : 'Nobody set' }; }) }] }] });
  }
  if (id === 'dr:res') {
    const c = await loadClan(), res = vals[0];
    return update({ content: 'Who receives **' + md(res) + '**?', components: [{ type: 1, components: [{ type: 3, custom_id: 'dr:to:' + res.slice(0, 80), placeholder: 'Pick a player', options: c.named.slice(0, 25).map((m) => ({ label: String(m.name).slice(0, 100), value: m.id })) }] }] });
  }
  if (id === 'dr:take' || p[0] === 'dr' && p[1] === 'to') {
    const sid = await needSid(); if (!sid) return update(linkPrompt(it, base));
    let c = await loadClan();
    const res = id === 'dr:take' ? vals[0] : id.slice(6), to = id === 'dr:take' ? sid : vals[0];
    if (!c.resources.includes(res) || !c.members[to]) return update({ content: 'That is not on the list any more.', components: [] });
    const old = c.drop.filter((d) => d.res === res);
    const data = { res, scope: 'c', to, note: '', by: sid, ts: Date.now() };
    await writeDoc('drops', old.length ? old[0].id : newId(), 'set', data);
    for (const d of old.slice(1)) await writeDoc('drops', d.id, 'delete').catch(() => {});
    later(refreshBoards(['drops']));
    return update({ content: '**' + md(res) + '** now goes to **' + md(c.members[to].name) + '**.', components: [] });
  }
  return reply({ content: 'This button is from an older version. Use the board again.' });
}
