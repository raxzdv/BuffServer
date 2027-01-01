'use strict';
// BuffBot: vinculación de Discord, roles y comandos /rol y /equipo. Sin dependencias y sin conexión permanente:
// Discord le manda los comandos por HTTP, así que corre en el mismo servicio que las cuentas.
const crypto = require('crypto');

const ROLES = { owner: [6, 'Owner'], dev: [5, 'Dev'], admin: [4, 'Admin'], staff: [3, 'Staff'], soporte: [2, 'Soporte'], vip: [1, 'VIP'], jugador: [0, 'Jugador'] };
const API = 'https://discord.com/api/v10';
const SESSION_MS = 30 * 864e5, LINK_MS = 5 * 60e3;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rnd = () => crypto.randomBytes(24).toString('hex');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

module.exports = function createBot({ getDB, persist, flush, limit, publicUrl, env = process.env }) {
  const ID = env.DISCORD_CLIENT_ID || '', SECRET = env.DISCORD_CLIENT_SECRET || '';
  const PUBKEY = env.DISCORD_PUBLIC_KEY || '', TOKEN = env.DISCORD_BOT_TOKEN || '', GUILD = env.DISCORD_GUILD_ID || '';
  const OWNERS = new Set(String(env.DISCORD_OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
  const ready = !!(ID && SECRET && publicUrl);
  const pending = new Map(); // state del launcher -> intento de vinculación

  const store = () => { const db = getDB(); if (!db.discord) db.discord = { users: {}, sessions: [] }; return db.discord; };
  const roleOf = (id) => (OWNERS.has(id) ? 'owner' : (store().users[id] || {}).role || 'jugador');
  const rank = (id) => ROLES[roleOf(id)][0];
  const view = (id) => {
    const u = store().users[id] || {}, role = roleOf(id);
    return { id, fixed: OWNERS.has(id), username: u.username || id, avatar: u.avatar || null, role, roleLabel: ROLES[role][1], canManage: ROLES[role][0] >= 5 };
  };
  const team = () => [...new Set([...OWNERS, ...Object.keys(store().users)])].map(view).sort((a, b) => ROLES[b.role][0] - ROLES[a.role][0]);

  function remember(du) {
    const u = store().users[du.id] || (store().users[du.id] = { role: 'jugador' });
    u.username = String(du.global_name || du.username || du.id).slice(0, 40);
    u.avatar = du.avatar ? `https://cdn.discordapp.com/avatars/${du.id}/${du.avatar}.png?size=64` : null;
  }

  // Pone nombre y foto a quien todavía solo aparece como número (necesita DISCORD_BOT_TOKEN).
  async function resolveNames() {
    if (!TOKEN) return;
    const missing = team().filter((u) => u.username === u.id && /^\d{15,25}$/.test(u.id)).slice(0, 10);
    let changed = false;
    await Promise.all(missing.map(async (u) => {
      try {
        const r = await fetch(`${API}/users/${u.id}`, { headers: { Authorization: 'Bot ' + TOKEN }, signal: AbortSignal.timeout(2000) });
        if (r.ok) { remember(await r.json()); changed = true; }
      } catch { /* se queda con el ID */ }
    }));
    if (changed) persist();
  }

  // Devuelve un mensaje de error, o '' si el rol se cambió.
  async function setRole(actor, target, role) {
    if (!/^\d{15,25}$/.test(target)) return 'ID de Discord no válido.';
    if (!ROLES[role]) return 'Ese rol no existe.';
    if (rank(actor) < 5) return 'Solo Owner y Dev pueden cambiar roles.';
    if (OWNERS.has(target)) return 'Ese Owner está fijado en DISCORD_OWNER_IDS y no se puede cambiar.';
    if (rank(actor) < 6 && (rank(target) >= rank(actor) || ROLES[role][0] >= rank(actor))) return 'Solo puedes manejar roles por debajo del tuyo.';
    if (!store().users[target]) {
      let du = { id: target };
      if (TOKEN) try { const r = await fetch(`${API}/users/${target}`, { headers: { Authorization: 'Bot ' + TOKEN }, signal: AbortSignal.timeout(1500) }); if (r.ok) du = await r.json(); } catch { /* se guarda solo el ID */ }
      remember(du);
    }
    store().users[target].role = role;
    persist();
    return '';
  }

  // ----- HTTP -----
  const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const page = (res, status, html) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    res.end(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>Buff Client</title><body style="font:17px system-ui;background:#0d0e11;color:#eee;display:grid;place-items:center;min-height:95vh;text-align:center"><main style="max-width:420px">${html}</main>`);
  };
  async function readRaw(req, max = 16384) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > max) throw Object.assign(new Error('grande'), { tooBig: true }); chunks.push(c); }
    return Buffer.concat(chunks).toString('utf8');
  }
  function sessionUser(req) {
    const t = (/^Bearer ([a-f0-9]{48})$/.exec(req.headers.authorization || '') || [])[1];
    const s = t && store().sessions.find((x) => x.h === sha(t) && x.exp > Date.now());
    return s ? { id: s.id, h: s.h } : null;
  }
  const findBy = (key, val) => { for (const p of pending.values()) if (p[key] && p[key] === val && p.exp > Date.now()) return p; return null; };

  async function interaction(req, res) {
    const raw = await readRaw(req, 65536);
    let ok = false;
    try {
      const key = crypto.createPublicKey({ key: Buffer.from('302a300506032b6570032100' + PUBKEY, 'hex'), format: 'der', type: 'spki' });
      const ts = String(req.headers['x-signature-timestamp'] || '');
      ok = crypto.verify(null, Buffer.from(ts + raw), key, Buffer.from(String(req.headers['x-signature-ed25519'] || ''), 'hex'));
    } catch { /* clave o firma mal formadas */ }
    if (!ok) return json(res, 401, { error: 'Firma inválida.' });
    const i = JSON.parse(raw);
    if (i.type === 1) return json(res, 200, { type: 1 }); // PING de Discord
    const reply = (content) => json(res, 200, { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
    if (i.type !== 2) return reply('No entiendo esa interacción.');
    const me = (i.member && i.member.user) || i.user;
    const cmd = i.data.name, sub = (i.data.options || [])[0] || {};
    const opt = (n) => ((sub.options || []).find((o) => o.name === n) || {}).value;
    if (cmd === 'equipo') {
      const list = team().filter((u) => u.role !== 'jugador').map((u) => `• **${u.roleLabel}** <@${u.id}>`);
      return reply(list.join('\n').slice(0, 1900) || 'Todavía no hay equipo.');
    }
    if (cmd !== 'rol') return reply('Comando desconocido.');
    const target = String(opt('usuario') || me.id);
    if (sub.name === 'ver') return reply(`<@${target}> tiene el rol **${view(target).roleLabel}**.`);
    const role = sub.name === 'quitar' ? 'jugador' : String(opt('rol'));
    const du = i.data.resolved && i.data.resolved.users && i.data.resolved.users[target];
    const before = JSON.stringify(store().users[target] || null);
    if (du && !store().users[target] && rank(me.id) >= 5) remember(du);
    const err = await setRole(me.id, target, role);
    if (err) { if (before === 'null') delete store().users[target]; return reply('❌ ' + err); }
    await flush();
    return reply(`✅ <@${target}> ahora es **${ROLES[role][1]}**.`);
  }

  // Devuelve true si la ruta era del bot.
  async function handle(req, res, url, ip) {
    const route = `${req.method === 'OPTIONS' ? 'OPTIONS' : req.method} ${url.pathname}`;
    const isBot = /^\/(health|me|event|auth\/\w+|admin\/(users|role)|discord\/interactions)$/.test(url.pathname);
    if (!isBot) return false;
    res.setHeader('Access-Control-Allow-Origin', '*'); // el launcher de Tauri llama desde su webview; se usa token, no cookies
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
    const now = Date.now();
    if (route === 'GET /event') { // público: lo consultan el mod y el launcher
      const e = store().event;
      json(res, 200, e && e.until > now ? { type: e.type, id: e.id, left: Math.round((e.until - now) / 1000) } : { type: 'none' });
      return true;
    }
    for (const [k, p] of pending) if (p.exp < now) pending.delete(k);

    if (route === 'GET /health') { json(res, 200, { ok: true, discord: ready }); return true; }
    if (route === 'POST /discord/interactions') { await interaction(req, res); return true; }
    if (!ready) { json(res, 503, { error: 'Discord no está configurado en el servidor.' }); return true; }

    if (route === 'POST /auth/start') {
      limit('link:' + ip, 10, 600e3);
      if (pending.size >= 500) { json(res, 429, { error: 'Hay demasiadas vinculaciones en curso. Espera un momento.' }); return true; }
      const state = rnd(), go = rnd(); // "state" lo guarda el launcher; "go" es lo único que viaja en el enlace
      pending.set(state, { go, exp: now + LINK_MS });
      json(res, 200, { url: `${publicUrl}/auth/go?s=${go}`, state });
    } else if (route === 'GET /auth/go') {
      const p = findBy('go', url.searchParams.get('s'));
      if (!p) { page(res, 400, '<h2>El enlace venció</h2><p>Pulsa otra vez «Vincular Discord» en el launcher.</p>'); return true; }
      const q = new URLSearchParams({ client_id: ID, response_type: 'code', scope: 'identify', redirect_uri: publicUrl + '/auth/callback', state: p.go });
      res.writeHead(302, { Location: 'https://discord.com/oauth2/authorize?' + q }); res.end();
    } else if (route === 'GET /auth/callback') {
      const p = findBy('go', url.searchParams.get('state')), code = url.searchParams.get('code');
      if (!p || !code) { page(res, 400, '<h2>No se pudo vincular</h2><p>Vuelve a intentarlo desde el launcher.</p>'); return true; }
      const t = await fetch(API + '/oauth2/token', { method: 'POST', body: new URLSearchParams({ client_id: ID, client_secret: SECRET, grant_type: 'authorization_code', code, redirect_uri: publicUrl + '/auth/callback' }), signal: AbortSignal.timeout(15000) });
      const tj = t.ok ? await t.json() : null;
      const r = tj && await fetch(API + '/users/@me', { headers: { Authorization: 'Bearer ' + tj.access_token }, signal: AbortSignal.timeout(15000) });
      if (!r || !r.ok) { console.error('Discord OAuth', t.status, r && r.status); page(res, 502, '<h2>Discord rechazó la vinculación</h2><p>Inténtalo en unos minutos.</p>'); return true; }
      p.user = await r.json(); p.nonce = rnd();
      page(res, 200, `<h2>¿Vincular ${esc(p.user.global_name || p.user.username)}?</h2><p>Confirma <b>solo si tú acabas de pulsar «Vincular Discord»</b> en tu launcher. Si alguien te mandó este enlace, cierra la pestaña.</p><form method=post action="/auth/confirm"><input type=hidden name=n value="${p.nonce}"><button style="font:inherit;padding:10px 24px">Sí, vincular</button></form>`);
    } else if (route === 'POST /auth/confirm') {
      const p = findBy('nonce', new URLSearchParams(await readRaw(req)).get('n'));
      if (!p || p.token) { page(res, 400, '<h2>El enlace venció</h2>'); return true; }
      remember(p.user);
      p.token = rnd();
      const s = store();
      s.sessions = s.sessions.filter((x) => x.exp > now);
      const mine = s.sessions.filter((x) => x.id === p.user.id);
      if (mine.length >= 5) s.sessions.splice(s.sessions.indexOf(mine[0]), 1);
      s.sessions.push({ h: sha(p.token), id: p.user.id, exp: now + SESSION_MS });
      persist(); await flush();
      page(res, 200, '<h2>¡Discord vinculado!</h2><p>Ya puedes volver al launcher.</p>');
    } else if (route === 'GET /auth/poll') {
      const state = url.searchParams.get('state'), p = pending.get(state);
      if (!p) json(res, 200, { status: 'expired' });
      else if (!p.token) json(res, 200, { status: 'pending' });
      else { pending.delete(state); json(res, 200, { status: 'ok', token: p.token }); }
    } else {
      const s = sessionUser(req);
      if (!s) { json(res, 401, { error: 'Vuelve a vincular tu Discord.' }); return true; }
      if (route === 'GET /me') json(res, 200, view(s.id));
      else if (route === 'POST /auth/logout') { store().sessions = store().sessions.filter((x) => x.h !== s.h); persist(); await flush(); json(res, 200, { ok: true }); }
      else if (route === 'POST /event') {
        if (roleOf(s.id) !== 'owner') { json(res, 403, { error: 'Solo el Owner puede lanzar eventos.' }); return true; }
        let b = {}; try { b = JSON.parse(await readRaw(req)); } catch { /* cuerpo vacío o roto */ }
        const type = String(b.type || '');
        if (!['none', 'navidad', 'halloween', 'anonuevo'].includes(type)) { json(res, 400, { error: 'Evento desconocido.' }); return true; }
        const min = Math.min(1440, Math.max(1, Number(b.minutes) || 30));
        store().event = type === 'none' ? null : { type, id: Date.now(), until: Date.now() + min * 60000 };
        persist(); await flush(); json(res, 200, { ok: true });
      }
      else if (route === 'GET /admin/users') {
        if (rank(s.id) < 5) json(res, 403, { error: 'Sin permiso.' }); else { await resolveNames(); json(res, 200, { users: team() }); }
      } else if (route === 'POST /admin/role') {
        let b = {}; try { b = JSON.parse(await readRaw(req)); } catch { /* cuerpo vacío o roto */ }
        const err = await setRole(s.id, String(b.id || ''), String(b.role || ''));
        if (err) json(res, 403, { error: err }); else { await flush(); json(res, 200, { ok: true }); }
      } else json(res, 404, { error: 'No existe.' });
    }
    return true;
  }

  // Da de alta los comandos al arrancar (con DISCORD_GUILD_ID aparecen al momento; sin él pueden tardar).
  async function registerCommands() {
    if (!ID || !TOKEN) return;
    const user = (required) => ({ type: 6, name: 'usuario', description: 'Usuario de Discord', required });
    const choices = Object.entries(ROLES).filter(([k]) => k !== 'jugador').map(([value, [, name]]) => ({ name, value }));
    const commands = [
      { name: 'rol', description: 'Roles de Buff Client', options: [
        { type: 1, name: 'dar', description: 'Dar un rol', options: [user(true), { type: 3, name: 'rol', description: 'Rol', required: true, choices }] },
        { type: 1, name: 'quitar', description: 'Quitar el rol', options: [user(true)] },
        { type: 1, name: 'ver', description: 'Ver un rol', options: [user(false)] }] },
      { name: 'equipo', description: 'Ver el equipo de Buff Client' }
    ];
    const r = await fetch(`${API}/applications/${ID}${GUILD ? '/guilds/' + GUILD : ''}/commands`, { method: 'PUT', headers: { Authorization: 'Bot ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(commands) });
    console.log(r.ok ? 'BuffBot: comandos /rol y /equipo registrados.' : 'BuffBot: no se pudieron registrar los comandos (' + r.status + ').');
  }

  return { handle, registerCommands };
};
