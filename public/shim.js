/* Clan HQ on Vercel: provides the same small data API the page used inside Claude
   (claude.use('db'), claude.use('user')) on top of /api, plus Steam sign-in screens. */
(function () {
  'use strict';
  var cache = {}, ver = -1, listeners = [], me = null, profiles = {}, timer = null, inflight = null;
  var POLL_MS = 5000;

  function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }
  function deepMerge(a, b) {
    var out = (a && typeof a === 'object' && !Array.isArray(a)) ? Object.assign({}, a) : {};
    Object.keys(b || {}).forEach(function (k) {
      var v = b[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) { if (v.__delete__ === true) delete out[k]; else out[k] = deepMerge(out[k], v); }
      else out[k] = v;
    });
    return out;
  }
  function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }

  /* ---------- snapshots ---------- */
  function fire(l) {
    var c = cache[l.col] || {};
    try {
      if (l.id) {
        var d = c[l.id];
        l.cb({ id: l.id, exists: d !== undefined, data: function () { return clone(d); }, metadata: { fromCache: false } });
      } else {
        var docs = Object.keys(c).map(function (id) { return { id: id, exists: true, data: function () { return clone(c[id]); } }; });
        if (l.order) docs.sort(function (a, b) { var x = (c[a.id] || {})[l.order.f], y = (c[b.id] || {})[l.order.f]; return (x > y ? 1 : x < y ? -1 : 0) * (l.order.dir === 'desc' ? -1 : 1); });
        if (l.limit) docs = docs.slice(0, l.limit);
        l.cb({ docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } });
      }
    } catch (e) { if (window.console) console.error(e); }
  }
  function emit(col) { listeners.forEach(function (l) { if (!col || l.col === col) fire(l); }); }

  /* ---------- server sync ---------- */
  async function pull(force) {
    if (inflight) return inflight;
    inflight = (async function () {
      try {
        var r = await fetch('/api/data?v=' + (force ? -1 : ver), { credentials: 'same-origin', cache: 'no-store' });
        if (r.status === 401 || r.status === 403) { location.reload(); return; }
        var j = await r.json();
        if (j.cols) { ver = j.ver; cache = j.cols; profiles = j.profiles || {}; emit(null); }
      } catch (e) {} finally { inflight = null; }
    })();
    return inflight;
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async function () { if (!document.hidden) await pull(false); schedule(); }, POLL_MS);
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) pull(false); });

  async function write(op, col, id, data) {
    // Show the change right away, then confirm with the server.
    cache[col] = cache[col] || {};
    if (op === 'set') cache[col][id] = clone(data);
    else if (op === 'update') cache[col][id] = deepMerge(cache[col][id], data);
    else delete cache[col][id];
    emit(col);
    var r = await fetch('/api/write', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'x-chq': '1' }, body: JSON.stringify({ op: op, col: col, id: id, data: data }) });
    var j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) { pull(true); var err = new Error(j.error || 'write_failed'); err.code = j.error; throw err; }
    setTimeout(function () { pull(false); }, 250);
  }

  function docRef(path) {
    var p = String(path).split('/'), col = p[0], id = p[1];
    return {
      id: id,
      set: function (d) { return write('set', col, id, d); },
      update: function (d) { return write('update', col, id, d); },
      delete: function () { return write('delete', col, id); },
      get: async function () { var d = (cache[col] || {})[id]; return { id: id, exists: d !== undefined, data: function () { return clone(d); } }; },
      onSnapshot: function (cb) { var l = { col: col, id: id, cb: cb }; listeners.push(l); if (ver >= 0) fire(l); return function () { listeners.splice(listeners.indexOf(l), 1); }; }
    };
  }
  function query(col, order, limit) {
    return {
      orderBy: function (f, dir) { return query(col, { f: f, dir: dir || 'asc' }, limit); },
      limit: function (n) { return query(col, order, n); },
      doc: function (id) { return docRef(col + '/' + id); },
      add: async function (d) { var id = newId(); await write('set', col, id, d); return { id: id }; },
      onSnapshot: function (cb) { var l = { col: col, cb: cb, order: order, limit: limit }; listeners.push(l); if (ver >= 0) fire(l); return function () { listeners.splice(listeners.indexOf(l), 1); }; }
    };
  }
  var db = { doc: docRef, collection: function (c) { return query(c, null, 0); } };

  var user = {
    id: async function () { return me.sid; },
    canEdit: async function () { return !!me.admin; },
    can: async function () { return true; },
    profiles: async function (ids) { var o = {}; (ids || []).forEach(function (i) { if (profiles[i]) o[i] = { name: profiles[i].name }; }); return o; }
  };
  async function accessCall(body) {
    var r = await fetch('/api/access', body ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'x-chq': '1' }, body: JSON.stringify(body) } : { credentials: 'same-origin', cache: 'no-store' });
    var j = await r.json(); if (!r.ok) throw new Error(j.error || 'failed'); return j;
  }
  var access = { list: function () { return accessCall(); }, act: function (action, sid) { return accessCall({ action: action, sid: sid }); } };
  var session = { me: function () { return me; }, signOut: function () { location.href = '/api/auth/logout'; } };

  /* ---------- sign-in screens ---------- */
  function gate(html) {
    var run = function () {
      document.body.innerHTML = '<div class="gate"><div class="gate-card">' + html + '</div></div>';
      var st = document.createElement('style');
      st.textContent = '*{box-sizing:border-box}html,body{background:#0f1217}body{padding:0!important;margin:0;color:#eef1f5;font-family:Inter,system-ui,sans-serif}.gate-card,.gate-card h1,.gate-id{color:#eef1f5}' +
        '.gate{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px}' +
        '.gate-card{width:min(420px,100%);background:#181c23;border:1px solid #232a35;border-radius:16px;padding:28px;display:grid;gap:14px;text-align:center}' +
        '.gate-card h1{margin:0;font-size:1.4rem}.gate-card p{margin:0;color:#9aa5b5;line-height:1.5}.gate-stripe{height:4px;border-radius:2px;background:repeating-linear-gradient(-45deg,#ffcc33 0 9px,transparent 9px 18px)}' +
        '.gate-btn{display:inline-flex;gap:10px;align-items:center;justify-content:center;background:#171a21;border:1px solid #3d4450;color:#fff;text-decoration:none;font-weight:600;padding:12px 18px;border-radius:10px}' +
        '.gate-btn:hover{background:#1b2838}.gate-form{display:grid;gap:10px}.gate-in{font:inherit;font-size:1rem;padding:12px 14px;border-radius:10px;border:1px solid #3d4450;background:#0f1217;color:#eef1f5;text-align:center}.gate-in:focus{outline:2px solid #ffcc33;outline-offset:0}.gate-btn{cursor:pointer;font:inherit;font-weight:600}.gate-err{color:#ff8a7a!important;margin:0}.gate-help{font-size:.85rem}.gate-id{font-family:ui-monospace,monospace;background:#0f1217;border-radius:8px;padding:8px;user-select:all}.gate a.small{color:#9aa5b5;font-size:.85rem}';
      document.head.appendChild(st);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
  }
  var steamIcon = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#fff"/><circle cx="15.5" cy="9" r="3" fill="none" stroke="#171a21" stroke-width="1.8"/><circle cx="8.5" cy="15.5" r="2.3" fill="#171a21"/><path d="M8.5 15.5 15.5 9" stroke="#171a21" stroke-width="1.8"/></svg>';
  function esc(s) { return String(s || '').replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function toast(text, bad) {
    var show = function () {
      var t = document.createElement('div');
      t.setAttribute('role', 'status');
      t.textContent = text;
      t.style.cssText = 'position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:9999;max-width:calc(100% - 32px);padding:12px 18px;border-radius:10px;font:600 14px system-ui,sans-serif;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.3);background:' + (bad ? '#b3261e' : '#5865f2');
      document.body.appendChild(t); setTimeout(function () { t.remove(); }, 6000);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show); else show();
  }
  async function linkDiscord(token) {
    try {
      var r = await fetch('/api/discord', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'x-chq': '1' }, body: JSON.stringify({ token: token }) });
      var k = {}; try { k = await r.json(); } catch (e) {}
      toast(r.ok ? 'Discord linked. You can use the buttons in Discord now.' : (k.error || 'Could not link Discord.'), !r.ok);
    } catch (e) { toast('Could not reach the server.', true); }
  }
  var ready = (async function () {
    var j;
    try { j = await (await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' })).json(); } catch (e) { j = { error: 'offline' }; }
    if (j.error) { gate('<div class="gate-stripe"></div><h1>Clan HQ</h1><p>Could not reach the server: ' + esc(j.error) + '</p>'); return false; }
    if (!j.signedIn) {
      gate('<div class="gate-stripe"></div><h1>Clan HQ</h1><p>Members only. Enter your Steam ID to get in.</p>' +
        '<form id="gate-form" class="gate-form"><input id="gate-id" class="gate-in" inputmode="numeric" autocomplete="off" placeholder="Steam ID, e.g. 7656119…" aria-label="Steam ID">' +
        (j.needCode ? '<input id="gate-code" class="gate-in" type="password" autocomplete="off" placeholder="Clan code" aria-label="Clan code">' : '') +
        '<button class="gate-btn" type="submit">Enter</button><p id="gate-err" class="gate-err" hidden></p></form>' +
        '<p class="gate-help">Find it in Steam: click your name at the top right, then <b>Account details</b>. Your profile link works too.</p>');
      var bind = function () {
        var f = document.getElementById('gate-form'); if (!f) return setTimeout(bind, 50);
        f.addEventListener('submit', async function (ev) {
          ev.preventDefault();
          var err = document.getElementById('gate-err'), c = document.getElementById('gate-code');
          try {
            var r = await fetch('/api/auth/id', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'x-chq': '1' }, body: JSON.stringify({ id: document.getElementById('gate-id').value, code: c ? c.value : '' }) });
            var k = await r.json();
            if (!r.ok) { err.textContent = k.error || 'Could not sign in.'; err.hidden = false; return; }
            location.reload();
          } catch (e) { err.textContent = 'Could not reach the server.'; err.hidden = false; }
        });
      };
      bind();
      return false;
    }
    if (!j.allowed) {
      gate('<div class="gate-stripe"></div><h1>Almost in' + (j.name ? ', ' + esc(j.name) : '') + '</h1><p>A clan admin needs to let you in. Tell them you have entered your ID, and they will see you in their list.</p><p>Your Steam ID</p><div class="gate-id">' + esc(j.sid) + '</div><p><a class="gate-btn" href="/">Check again</a></p><a class="small" href="/api/auth/logout">Sign out</a>');
      return false;
    }
    me = j;
    var link = new URLSearchParams(location.search).get('link');
    if (location.search) history.replaceState(null, '', location.pathname + location.hash);
    if (link) linkDiscord(link);
    await pull(true); schedule();
    return true;
  })();

  window.claude = {
    use: async function (name) {
      var ok = await ready;
      if (!ok) return new Promise(function () {}); // the sign-in screen is showing; the page waits
      return { db: db, user: user, access: me && me.admin ? access : null, session: session }[name] || null;
    }
  };
})();
