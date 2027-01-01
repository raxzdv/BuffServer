'use strict';
// Voz de Buff: WebSocket sin dependencias en /voice. Solo reenvía audio en memoria (no se graba nada).
// Dos jugadores se oyen solo si AMBOS se ven cerca dentro del juego, así funciona en cualquier server.
const crypto = require('crypto');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const RANGE = 48, FULL = 8, MAX_AUDIO = 400, MAX_CLIENTS = 200, MAX_CALL = 10;

function frame(op, data) {
  const n = data.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
  return Buffer.concat([head, data]);
}

module.exports = function voice(server, { getDB, limit }) {
  const clients = new Map(); // nick en minúsculas -> cliente
  const calls = new Map(); // id de la llamada (hash del código de grupo) -> clientes dentro

  const say = (c, obj) => { if (!c.sock.destroyed) c.sock.write(frame(1, Buffer.from(JSON.stringify(obj)))); };
  function tell(room) {
    const members = [...room].map((p) => p.name);
    for (const p of room) say(p, { members });
  }
  // Llamada de grupo: el servidor solo ve un hash, nunca el código con el que se cifra el chat.
  function setCall(c, id) {
    if (c.call === id) return;
    const old = calls.get(c.call);
    if (old) { old.delete(c); if (old.size) tell(old); else calls.delete(c.call); }
    c.call = '';
    if (!id) return;
    const room = calls.get(id) || new Set();
    if (room.size >= MAX_CALL) return say(c, { full: MAX_CALL });
    calls.set(id, room.add(c));
    c.call = id;
    tell(room);
  }

  function userFor(ticket) {
    const h = sha(ticket), now = Date.now();
    return Object.values(getDB().users).find((u) => u.voice && u.voice.h === h && u.voice.exp > now) || null;
  }

  function onText(c, buf) {
    let m; try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (m && Number.isInteger(m.emote)) return onEmote(c, m.emote);
    if (!m || typeof m.near !== 'object' || !m.near) return;
    if (typeof m.call === 'string') setCall(c, /^[a-f0-9]{64}$/.test(m.call) ? m.call : '');
    c.near = new Map(Object.entries(m.near).slice(0, 60)
      .map(([k, v]) => [k.toLowerCase(), Number(v)]).filter(([, v]) => v >= 0 && v <= RANGE));
  }

  // Bailes: mismo criterio que la voz (solo entre quienes se ven cerca), como mucho 2 por segundo.
  function onEmote(c, id) {
    const now = Date.now();
    if (id < 0 || id > 15 || now - (c.danced || 0) < 500) return;
    c.danced = now;
    const msg = frame(1, Buffer.from(JSON.stringify({ emote: id, from: c.name })));
    for (const nick of c.near.keys()) {
      const p = clients.get(nick);
      if (p && p !== c && p.near.has(c.nick)) p.sock.write(msg);
    }
  }

  function onAudio(c, data) {
    if (!data.length || data.length > MAX_AUDIO) return;
    const now = Date.now();
    if (now - c.win > 1000) { c.win = now; c.n = 0; }
    if (++c.n > 30) return; // lo normal son 25 por segundo
    const name = Buffer.from(c.name, 'ascii');
    const send = (p, vol) => p.sock.write(frame(2, Buffer.concat([Buffer.from([name.length]), name, Buffer.from([vol]), data])));
    // En llamada, tu voz solo la oye el grupo (a volumen completo, estén donde estén).
    const room = calls.get(c.call);
    if (room) {
      for (const p of room) if (p !== c && p.sock.writableLength <= 32768) send(p, 255);
      return;
    }
    for (const nick of c.near.keys()) {
      const p = clients.get(nick);
      if (!p || p === c) continue;
      const d = p.near.get(c.nick);
      if (d === undefined || p.sock.writableLength > 32768) continue; // no lo ve cerca, o va atrasado
      const vol = Math.round(255 * Math.min(1, Math.max(0, (RANGE - d) / (RANGE - FULL))));
      send(p, vol);
    }
  }

  server.on('upgrade', (req, sock) => {
    sock.on('error', () => sock.destroy());
    const no = (s) => sock.end(`HTTP/1.1 ${s}\r\nConnection: close\r\n\r\n`);
    try { limit('voz:' + sock.remoteAddress, 120, 60e3); } catch { return no('429 Too Many Requests'); }
    const key = req.headers['sec-websocket-key'];
    if (req.url !== '/voice' || !key) return no('404 Not Found');
    const t = (/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '') || [])[1];
    const u = t && userFor(t);
    if (!u) return no('401 Unauthorized');
    const nick = u.voice.mc.toLowerCase();
    if (!clients.has(nick) && clients.size >= MAX_CLIENTS) return no('503 Service Unavailable');
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.setNoDelay(true);
    sock.setTimeout(30000, () => sock.destroy()); // el mod manda su lista cada 0,5 s
    const before = clients.get(nick);
    if (before) { setCall(before, ''); before.sock.destroy(); }
    const c = { sock, nick, name: u.voice.mc, near: new Map(), call: '', win: 0, n: 0 };
    clients.set(nick, c);
    sock.on('close', () => { setCall(c, ''); if (clients.get(nick) === c) clients.delete(nick); });

    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const fin = buf[0] & 0x80, op = buf[0] & 15, masked = buf[1] & 0x80;
        let len = buf[1] & 127, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        if (!fin || !masked || len === 127 || len > 4096) return sock.destroy();
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
        for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
        buf = buf.subarray(off + 4 + len);
        if (op === 1) onText(c, data);
        else if (op === 2) onAudio(c, data);
        else if (op === 9) sock.write(frame(10, data.subarray(0, 125)));
        else if (op === 8) return sock.end(frame(8, Buffer.alloc(0)));
      }
    });
  });
};
